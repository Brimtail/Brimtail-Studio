// The rows behind connected chats, always read inside one project.
import path from "node:path";
import { notFound } from "../errors.js";
import type { Studio } from "../studio.js";

export interface Link {
  id: string;
  project_id: string;
  source: "claude" | "codex";
  source_id: string;
  name: string;
  folder: string;
  next_byte: number;
  session_id: string | null;
  start_memory: string | null;
  created_at: string;
  synced_at: string | null;
}
export interface Round {
  id: string;
  project_id: string;
  link_id: string;
  source_id: string;
  bytes: number;
  from_byte: number;
  next_byte: number;
  title: string;
  created_at: string;
  manifest: string;
  selected: string;
  completed: number;
  status: string;
  write_notes: number;
  counts: string;
}
export function getLink(s: Studio, projectId: string, id: string): Link {
  const row = s.db.get<Link>("SELECT * FROM chat_links WHERE project_id = ? AND id = ?", projectId, id);
  if (!row) throw notFound("Connected chat");
  return row;
}
/** The chats a session is connected to: one, unless several chats share a folder. */
export const sessionLinks = (s: Studio, sessionId: string) => s.db.all<Link>("SELECT * FROM chat_links WHERE session_id = ? ORDER BY created_at DESC", sessionId);

export function getRound(s: Studio, projectId: string, id: string): Round {
  const row = s.db.get<Round>("SELECT * FROM chat_imports WHERE project_id = ? AND id = ? AND link_id IS NOT NULL", projectId, id);
  if (!row) throw notFound("Import");
  return row;
}
export const lastRound = (s: Studio, linkId: string) => s.db.get<Round>("SELECT * FROM chat_imports WHERE link_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", linkId) ?? null;


// ---------- the chat's first folder is a backup ----------

const plain = (p: string) => path.resolve(p).toLowerCase();
const within = (child: string, parent: string) => {
  const r = path.relative(plain(parent), plain(child));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

/** Where the work happens, and the chat's first folder, which nobody touches. Null when that's the same place. */
export function chatFolders(s: Studio, link: Pick<Link, "project_id" | "folder">): { work: string; backup: string } | null {
  const work = s.db.get<{ root_path: string | null }>("SELECT root_path FROM projects WHERE id = ?", link.project_id)?.root_path;
  if (!work || !link.folder || within(link.folder, work)) return null;
  return { work, backup: link.folder };
}

/** Paths into the chat's first folder, as paths into the project's folder. */
export function movePaths(text: string, f: { work: string; backup: string } | null): string {
  if (!f) return text;
  const pattern = (p: string) => p.split(/[\\/]+/).filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]+");
  // Not a longer name that only starts the same, and not the project's folder when that's inside it.
  const inner = within(f.work, f.backup) ? `(?![\\\\/]+${pattern(path.relative(f.backup, f.work))})` : "";
  return text.replace(new RegExp(`(?<![\\w])${pattern(f.backup)}(?![\\w-]|\\.\\w)${inner}`, "gi"), () => f.work);
}

const WHERE = "**Where to work:**";
/** The "Start here" page without, and with, Brimtail's own line about the folders. */
export const withoutWhere = (page: string) => page.split("\n").filter((l) => !l.startsWith(WHERE)).join("\n").replace(/\n{3,}/g, "\n\n");
export function withWhere(page: string, f: { work: string; backup: string } | null): string {
  if (!f) return page;
  const [first = "", ...rest] = movePaths(withoutWhere(page), f).trim().split("\n");
  const line = `${WHERE} everything happens in \`${f.work}\`. The chat's first folder, \`${f.backup}\`, is the user's backup: never change, add, move or delete anything in it.`;
  return first.startsWith("#") ? [first, "", line, "", rest.join("\n").trim()].join("\n").trim() : [line, "", first, ...rest].join("\n").trim();
}

/** What a connected chat has to know in every conversation: where to work, what to leave alone, and to keep small things small. */
export function linkedRules(s: Studio, sessionId: string): string | null {
  const all = sessionLinks(s, sessionId);
  if (!all.length) return null;
  const project = s.db.get<{ name: string; root_path: string | null }>("SELECT name, root_path FROM projects WHERE id = ?", all[0]!.project_id)!;
  const backups = [...new Set(all.map((l) => chatFolders(s, l)?.backup).filter(Boolean))];
  return [
    `This chat is connected to the Brimtail project "${project.name}".`,
    ...(backups.length
      ? [
          `Work in ${project.root_path}: every file you make or change goes there, and every shell command starts with cd to it.`,
          `${backups.join(" and ")} is the user's backup, although this chat was opened there: never change, add, move or delete anything in it, with any tool or command. Reading it is fine.`,
        ]
      : []),
    "A small thing the user asks for in this chat (one or two files, nothing to plan) needs no task, review, lesson or memory, whatever the project's rules say: lock the file, do it, say it's done. Anything bigger follows the project's rules.",
  ].join(" ");
}
