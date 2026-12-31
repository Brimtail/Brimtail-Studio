// What a connected chat can do with its own project ("Brimtail sync", "Brimtail check", "Brimtail help"),
// and the list of connected chats the app shows.
import { invalid } from "../errors.js";
import type { Actx, Studio } from "../studio.js";
import { getProject, type AgentContext } from "../domains/projects.js";
import { markContextRead, projectUpdates } from "../domains/context.js";
import { chats } from "./engine.js";
import { connection } from "./connect.js";
import { copyFiles, copyStatus, folderState, scanFiles } from "./files.js";
import { chatFolders, getLink, lastRound, linkedRules, sessionLinks, type Link } from "./links.js";
import { notes } from "./notes.js";

export const COMMANDS = [
  { say: "Brimtail sync", does: "Checks this chat and the project, shows what's new on both sides, and brings both up to date after you say yes." },
  { say: "Brimtail check", does: "Shows if this chat is connected, to which project and folder, and when it was last updated." },
  { say: "Brimtail help", does: "Shows this list." },
];

/** A session can only ever reach the chats connected with it. */
function own(s: Studio, ctx: AgentContext, chat?: string): Link {
  const mine = sessionLinks(s, ctx.sessionId);
  if (!mine.length) throw invalid("This chat isn't connected to Brimtail as a synced chat. The user can connect it in Brimtail: Projects, Connect existing chat.");
  if (mine.length === 1 && !chat) return mine[0]!;
  const hit = mine.filter((l) => l.name === chat);
  if (hit.length !== 1) throw invalid(`More than one chat uses this connection. Ask the user which one this is, and pass its name as chat: ${mine.map((l) => JSON.stringify(l.name)).join(", ")}`);
  return hit[0]!;
}

/** A time as the user's own clock shows it. */
const local = (iso: string | null) => (iso ? `${new Date(iso).toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" })} (the user's own time)` : null);

export function brimtailCheck(s: Studio, ctx: AgentContext) {
  const project = getProject(s, ctx.projectId);
  return {
    connected: true, project: project.name, work_in: project.root_path,
    chats: sessionLinks(s, ctx.sessionId).map((l) => ({ chat: l.name, backup_folder: chatFolders(s, l)?.backup ?? null, last_updated: local(l.synced_at), memories: notes.linkStatus(s, l).status })),
    rules: linkedRules(s, ctx.sessionId),
    tell_user: "Say in a sentence or two: connected, to which project and folder, and when it was last updated. New work goes in work_in; backup_folder stays exactly as it is.",
  };
}

export const brimtailHelp = () => ({ commands: COMMANDS, tell_user: "Show these commands. Normal sentences work too, like \"update the project with what we did\"." });

/** Without `key`: looks and saves nothing. With the key of that look, after the user's yes: brings both sides up to date. */
export async function brimtailSync(s: Studio, ctx: AgentContext, a: Actx, args: { chat?: string; key?: string; pictures?: boolean; files?: boolean }) {
  const link = own(s, ctx, args.chat);
  // What this chat's own import wrote isn't news to it.
  const news = projectUpdates(s, ctx) as any;
  if (Array.isArray(news.memories)) {
    const mine = new Set(s.db.all<{ id: string }>("SELECT x.memory_id id FROM chat_import_memories x JOIN chat_imports i ON i.id = x.import_id WHERE i.link_id = ?", link.id).map((r) => r.id));
    news.memories = news.memories.filter((m: any) => !mine.has(m.id));
  }
  if (!args.key) {
    const found = chats.shown(await chats.check(s, ctx.projectId, link.id));
    const files = await scanFiles(s, link);
    return {
      chat_to_project: { key: found.id, new_messages: found.messages, new_pictures: found.images.length, passwords_left_out: found.redacted, new_files: files.added.length, changed_files: files.changed.length },
      project_to_chat: news,
      tell_user: "Nothing was saved yet. Tell the user in a few simple lines what's new on both sides and ask if you may update. Only after a yes, call brimtail_sync again with this key, pictures: true if the pictures may go in too (Brimtail can't check pictures for passwords), and files: true if the new files may be copied into the project folder. Changed files are never replaced here: the user picks those in Brimtail (Projects, Connected chats).",
    };
  }
  const t = chats.ticketOf(s, ctx.projectId, args.key);
  if (t.link !== link.id) throw invalid("That key isn't from this chat. Call brimtail_sync without a key first.");
  const saved = t.hashes.length ? chats.start(s, ctx.projectId, args.key, args.pictures ? [...t.images.keys()] : [], undefined, a) : null;
  let copied: unknown = null;
  if (args.files && folderState(s, link) === "ready" && (await scanFiles(s, link)).added.length) copied = await copyFiles(s, link, [], a, false);
  markContextRead(s, ctx.sessionId);
  const writes = !saved ? "" : !lastRound(s, link.id)?.write_notes ? " No memories are written from it: the user turned that off for this chat (they can start it in Brimtail, Projects, Connected chats)." : (await notes.available(link.source)) ? " Brimtail writes the new memories in the background." : " No memories are written from it: that isn't possible on this PC right now.";
  return {
    saved: saved ? { new_messages: t.counts.messages, new_pictures: args.pictures ? t.images.size : 0 } : "nothing new in this chat",
    copying_files: !!copied, project_to_chat: news,
    tell_user: `Say it's done in one or two lines.${writes} You're up to date with the project through project_to_chat: look things up with memory_get when you need them. The user can undo this update in Brimtail (Projects, Connected chats).`,
  };
}

export const commandAdmin: Record<string, (s: Studio, p: any) => unknown> = {
  "links.commands": () => COMMANDS,
  "links.list": (s, { project_id: p }) =>
    s.db.all<{ id: string }>("SELECT id FROM chat_links WHERE project_id = ? ORDER BY created_at DESC", p).map(({ id }) => {
      const l = getLink(s, p, id);
      const round = lastRound(s, l.id);
      return {
        id: l.id, source: l.source, name: l.name, folder: l.folder, created_at: l.created_at, synced_at: l.synced_at, start_memory: l.start_memory,
        folder_state: folderState(s, l), connection: connection(s, l), copy: copyStatus(s, l),
        round: round && chats.status(s, round), notes: round && notes.linkStatus(s, l), start_waiting: notes.waiting(s, l),
        updates: s.db.get<{ n: number }>("SELECT COUNT(*) n FROM chat_imports WHERE link_id = ? AND from_byte > 0", l.id)!.n,
        messages: s.db.get<{ n: number }>("SELECT COUNT(*) n FROM chat_import_events e JOIN chat_imports i ON i.id = e.import_id WHERE i.link_id = ? AND e.kind IN ('user','agent')", l.id)!.n,
        memories: s.db.get<{ n: number }>("SELECT COUNT(DISTINCT x.memory_id) n FROM chat_import_memories x JOIN chat_imports i ON i.id = x.import_id WHERE i.link_id = ?", l.id)!.n,
      };
    }),
};
