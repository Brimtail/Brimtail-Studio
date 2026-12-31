// Connected chats: a Claude or Codex chat the user picked, brought into one project and kept up to
// date. The first import and every later update are one row in chat_imports each: they read the
// chat from where the last one stopped, save what was said, the pictures the user kept and the
// files worked on, and can be stopped, continued and taken back. No AI is used here (notes.ts does that).
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { USER, type Actx, type Studio } from "../studio.js";
import { createBackup } from "../backup.js";
import { json, newId, now } from "../db.js";
import { conflict, invalid, notFound } from "../errors.js";
import { getProject } from "../domains/projects.js";
import { deleteArtifact, shareArtifact } from "../domains/artifacts.js";
import { deleteMemory, restoreRevision } from "../domains/memories.js";
import { getLink, getRound, lastRound, type Link, type Round } from "./links.js";
import { disconnect } from "./connect.js";
import { chatSize, listChats, readChat, readImage, type ChatEvent, type ChatListing } from "./readers.js";

type Event = Omit<ChatEvent, "kind" | "at"> & { kind: string; at?: string };
export interface Source {
  list(s: Studio): Promise<ChatListing[]>;
  read(id: string, endByte: number, fromByte: number): AsyncIterable<Event>;
  /** The file's size now; null when it's gone. */
  size(id: string): Promise<number | null>;
  /** One picture straight from its line. */
  image?(id: string, offset: number, hash: string): Promise<{ mediaType: string; data: string } | null>;
}

interface Counts {
  messages: number;
  images: number;
  files: number;
  skipped: number;
  redacted: number;
  chars: number;
}
interface Ticket {
  key: string;
  chat: Pick<ChatListing, "id" | "source" | "name" | "folder">;
  link: string | null;
  bytes: number;
  from: number;
  next: number;
  hashes: string[];
  images: Map<string, number>;
  counts: Counts;
}
type Method = (s: Studio, p: any) => unknown;

/** What notes.ts does with an import: write its memories once it's saved, stop when it's removed. */
export interface Hooks {
  imported?: (s: Studio, projectId: string, importId: string) => void;
  removed?: (s: Studio, importId: string) => void;
}

/** What was said in one import, in order. Never file names or tool output. */
export function* importText(s: Studio, projectId: string, id: string): Iterable<{ kind: string; text: string }> {
  if (getRound(s, projectId, id).status !== "done") throw invalid("Finish importing first");
  // A page at a time: a query left open for the minutes Claude needs would block the daily backup.
  for (let part = 0; ; part += 20) {
    const rows = s.db.all<{ kind: string; text: string }>("SELECT kind, text FROM chat_import_events WHERE import_id = ? AND part >= ? AND part < ? AND kind IN ('user','agent','summary') ORDER BY part, seq", id, part, part + 20);
    yield* rows;
    if (!rows.length && !s.db.get("SELECT 1 FROM chat_import_events WHERE import_id = ? AND part >= ? LIMIT 1", id, part + 20)) return;
  }
}

const FORMATS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const imageId = (e: Event) => createHash("sha256").update(e.data!).digest("hex");
const usableImage = (e: Event) => !!e.data && Object.hasOwn(FORMATS, e.mediaType ?? "") && Buffer.byteLength(e.data, "base64") <= 25 * 1024 * 1024;
const SAID = ["user", "agent", "summary"];

/** Batches of bounded size, each with a digest, so a continued import can tell that nothing changed. */
async function* batches(events: AsyncIterable<Event>) {
  let batch: Event[] = [];
  let size = 0;
  let hash = createHash("sha256");
  for await (const e of events) {
    const encoded = JSON.stringify(e);
    hash.update(encoded);
    batch.push(e);
    size += encoded.length;
    if (size >= 512 * 1024 || batch.length >= 128) {
      yield { batch, digest: hash.digest("hex") };
      batch = [];
      size = 0;
      hash = createHash("sha256");
      await yieldTurn();
    }
  }
  if (batch.length) yield { batch, digest: hash.digest("hex") };
}

function saveBatch(s: Studio, projectId: string, id: string, part: number, batch: Event[], selected: Set<string>) {
  s.db.tx(() => {
    const insert = s.db.raw.prepare("INSERT INTO chat_import_events VALUES (?,?,?,?,?)");
    for (const [seq, e] of batch.entries()) {
      if (e.kind === "file" && e.path) insert.run(id, part, seq, e.kind, e.path);
      if (SAID.includes(e.kind) && e.text) insert.run(id, part, seq, e.kind, e.text);
      if (e.kind !== "image" || !usableImage(e)) continue;
      const key = imageId(e);
      if (!selected.delete(key)) continue;
      const filename = `chat-${key.slice(0, 16)}.${FORMATS[e.mediaType!]}`;
      const art = shareArtifact(s, projectId, { filename, title: filename, kind: "image", attachment: true, data_base64: e.data });
      insert.run(id, part, seq, "image", art.id);
    }
    s.db.run("UPDATE chat_imports SET completed = ? WHERE id = ?", part + 1, id);
  });
}

export function createChatAdmin(source: Source, hooks: Hooks = {}) {
  // The list and one short-lived preview per project. Nothing of it is saved.
  const sessions = new WeakMap<Studio, Map<string, { chats: Map<string, ChatListing>; tickets: Map<string, Ticket>; expires: number }>>();
  const runs = new WeakMap<Studio, Map<string, { stop: boolean; done: Promise<void> }>>();
  const running = (s: Studio) => {
    if (!runs.has(s)) runs.set(s, new Map());
    return runs.get(s)!;
  };
  function session(s: Studio, projectId: string) {
    if (!sessions.has(s)) sessions.set(s, new Map());
    const all = sessions.get(s)!;
    let ctx = all.get(projectId);
    if (!ctx || Date.now() > ctx.expires) all.set(projectId, (ctx = { chats: new Map(), tickets: new Map(), expires: 0 }));
    ctx.expires = Date.now() + 3_600_000;
    return ctx;
  }

  function status(s: Studio, row: Round) {
    const run = running(s).get(row.id);
    return {
      id: row.id, link_id: row.link_id, title: row.title, created_at: row.created_at, first: row.from_byte === 0,
      completed: row.completed, total: json<string[]>(row.manifest, []).length, counts: json<Partial<Counts>>(row.counts, {}),
      status: run ? (run.stop ? "stopping" : "running") : row.status,
    };
  }

  function resume(s: Studio, projectId: string, row: Round) {
    const active = running(s);
    if (active.has(row.id) || row.status === "done") return status(s, row);
    const run = { stop: false, done: Promise.resolve() };
    active.set(row.id, run);
    const setStatus = (value: string) => s.db.run("UPDATE chat_imports SET status = ? WHERE id = ?", value, row.id);
    setStatus("paused"); // A crash leaves an import you can continue, never one that only looks busy.
    async function work() {
      await yieldTurn();
      if (run.stop) return;
      const hashes = json<string[]>(row.manifest, []);
      const selected = new Set(json<string[]>(row.selected, []));
      let part = 0;
      for await (const { batch, digest } of batches(source.read(row.source_id, row.bytes, row.from_byte))) {
        if (run.stop) return;
        if (hashes[part] !== digest) return void setStatus("changed");
        // Earlier parts are read again, so repeats are still recognised after a restart.
        if (part >= row.completed) saveBatch(s, projectId, row.id, part, batch, selected);
        else for (const e of batch) if (e.kind === "image" && e.data) selected.delete(imageId(e));
        part++;
      }
      if (part !== hashes.length) return void setStatus("changed");
      s.db.tx(() => {
        setStatus("done");
        s.db.run("UPDATE chat_links SET next_byte = ?, synced_at = ? WHERE id = ?", row.next_byte, now(), row.link_id);
      });
      s.emit({ topic: "projects", project_id: projectId });
      if (row.write_notes) hooks.imported?.(s, projectId, row.id);
    }
    run.done = work()
      .catch((e) => {
        console.error("[core] chat import failed:", e);
        if (s.db.raw.isOpen) setStatus("error");
      })
      .finally(() => void active.delete(row.id));
    return status(s, row);
  }

  /** Reads a chat from `from` on and says what's there. Saves nothing. */
  async function preview(s: Studio, projectId: string, chat: Ticket["chat"], bytes: number, from: number, link: string | null) {
    const counts: Counts = { messages: 0, images: 0, files: 0, skipped: 0, redacted: 0, chars: 0 };
    const images = new Map<string, number>();
    const hashes: string[] = [];
    let next = from;
    for await (const { batch, digest } of batches(source.read(chat.id, bytes, from))) {
      hashes.push(digest);
      for (const e of batch) {
        // A cut-off last line (the app is writing it right now) is read again next time.
        next = e.kind === "skipped" && e.text === "unreadable" ? e.offset : e.offset + 1;
        counts.redacted += e.redacted ?? 0;
        if (e.kind === "user" || e.kind === "agent") counts.messages++;
        if (SAID.includes(e.kind)) counts.chars += e.text?.length ?? 0;
        if (e.kind === "file" && e.path) counts.files++;
        if (e.kind === "image" && usableImage(e)) {
          if (!images.has(imageId(e))) images.set(imageId(e), e.offset);
        } else if (e.kind === "skipped" || e.kind === "image") counts.skipped++;
      }
    }
    counts.images = images.size;
    const ticket: Ticket = { key: newId("preview"), chat, link, bytes, from, next, hashes, images, counts };
    session(s, projectId).tickets = new Map([[ticket.key, ticket]]);
    return ticket;
  }
  const shown = (t: Ticket) => ({ id: t.key, title: t.chat.name, link_id: t.link, ...t.counts, images: [...t.images.keys()] });
  function ticketOf(s: Studio, projectId: string, key: string) {
    const t = session(s, projectId).tickets.get(key);
    if (!t) throw invalid("Preview the chat again: this preview is no longer open");
    return t;
  }

  /** What's new in a connected chat since the last import or update. Saves nothing. */
  async function check(s: Studio, projectId: string, linkId: string) {
    const link = getLink(s, projectId, linkId);
    const last = lastRound(s, link.id);
    if (last && last.status !== "done") throw conflict("The last import of this chat isn't finished yet. Continue it in Brimtail first (Projects, Connected chats).");
    const size = await source.size(link.source_id);
    if (size === null) throw notFound("The chat's file. It may have been deleted or moved, so there is nothing to update from it. The chat");
    return preview(s, projectId, { id: link.source_id, source: link.source, name: link.name, folder: link.folder }, size, link.next_byte, link.id);
  }

  /** Saves a previewed import or update. */
  function start(s: Studio, projectId: string, key: string, images: string[], write: boolean | undefined, by: Actx = USER) {
    const t = ticketOf(s, projectId, key);
    if (!Array.isArray(images) || images.some((k) => !t.images.has(k))) throw invalid("Unknown image");
    const have = s.db.get<Link>("SELECT * FROM chat_links WHERE project_id = ? AND source_id = ?", projectId, t.chat.id);
    if (!t.link && have) throw conflict("This chat is already connected to this project. Use Update on it instead.");
    if (t.link && have?.next_byte !== t.from) throw invalid("Something was added since this check. Check again.");
    if (!t.hashes.length) throw invalid("There is nothing new to add");
    // A way back if anything goes wrong: the whole database as it is now.
    if (!t.link) createBackup(s, "before-import");
    // An update does as the import did: with or without memories.
    const writeNotes = write ?? (t.link ? !!lastRound(s, t.link)?.write_notes : true);
    const id = newId("import");
    s.db.tx(() => {
      const linkId = t.link ?? newId("lnk");
      if (!t.link)
        s.db.run("INSERT INTO chat_links (id, project_id, source, source_id, name, folder, created_at) VALUES (?,?,?,?,?,?,?)", linkId, projectId, t.chat.source, t.chat.id, t.chat.name, t.chat.folder, now());
      s.db.run(
        "INSERT INTO chat_imports (id, project_id, link_id, created_at, source_id, bytes, from_byte, next_byte, title, manifest, selected, write_notes, counts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, projectId, linkId, now(), t.chat.id, t.bytes, t.from, t.next, t.chat.name, JSON.stringify(t.hashes), JSON.stringify([...new Set(images)]), writeNotes ? 1 : 0, JSON.stringify({ ...t.counts, images: new Set(images).size }),
      );
    });
    session(s, projectId).tickets.delete(key);
    s.log(by, projectId, t.link ? "chat.update" : "chat.import", { type: "chat", id }, { messages: t.counts.messages });
    return resume(s, projectId, getRound(s, projectId, id));
  }

  /** Takes back one import: its text, pictures and memories. Memories changed by hand since are kept. */
  function takeBack(s: Studio, row: Round) {
    hooks.removed?.(s, row.id);
    const gone = { memories: 0, kept: 0, restored: 0, images: 0 };
    for (const m of s.db.all<{ memory_id: string; created: number; before_revision: number; after_revision: number; revision: number }>(
      "SELECT x.*, m.revision FROM chat_import_memories x JOIN memories m ON m.id = x.memory_id WHERE x.import_id = ?", row.id)) {
      if (m.revision !== m.after_revision) gone.kept++;
      else if (m.created) {
        deleteMemory(s, row.project_id, m.memory_id);
        gone.memories++;
      } else {
        restoreRevision(s, row.project_id, m.memory_id, m.before_revision);
        // Back to how the import before this one left it, so that one can be taken back too.
        const after = s.db.get<{ revision: number }>("SELECT revision FROM memories WHERE id = ?", m.memory_id)!.revision;
        s.db.run("UPDATE chat_import_memories SET after_revision = ? WHERE memory_id = ? AND import_id <> ? AND after_revision = ?", after, m.memory_id, row.id, m.before_revision);
        gone.restored++;
      }
    }
    for (const e of s.db.all<{ text: string }>("SELECT text FROM chat_import_events WHERE import_id = ? AND kind = 'image'", row.id)) {
      if (!s.db.get("SELECT 1 FROM artifacts WHERE id = ?", e.text)) continue;
      deleteArtifact(s, row.project_id, e.text);
      gone.images++;
    }
    s.db.run("DELETE FROM chat_imports WHERE id = ?", row.id);
    return gone;
  }
  async function settle(s: Studio, id: string) {
    const run = running(s).get(id);
    if (!run) return;
    run.stop = true;
    await run.done;
  }

  const admin: Record<string, Method> = {
    "chats.list": async (s, { project_id: p }) => {
      getProject(s, p);
      const list = await source.list(s);
      const ctx = session(s, p);
      ctx.chats = new Map(list.map((c) => [c.id, c]));
      const linked = new Map(s.db.all<{ id: string; source_id: string }>("SELECT id, source_id FROM chat_links WHERE project_id = ?", p).map((l) => [l.source_id, l.id]));
      return list.map((c) => ({ ...c, link_id: linked.get(c.id) ?? null }));
    },
    "chats.preview": async (s, { project_id: p, id }) => {
      const chat = session(s, p).chats.get(id);
      if (!chat) throw notFound("Chat"); // Only what the list showed: never a run Brimtail started, or a path.
      return shown(await preview(s, p, chat, chat.bytes, 0, null));
    },
    "chats.image": async (s, { project_id: p, preview_id, image }) => {
      const t = ticketOf(s, p, preview_id);
      const offset = t.images.get(image);
      if (offset === undefined) throw notFound("Image");
      const quick = await source.image?.(t.chat.id, offset, image);
      if (quick) return `data:${quick.mediaType};base64,${quick.data}`;
      for await (const e of source.read(t.chat.id, t.bytes, t.from)) if (e.kind === "image" && usableImage(e) && imageId(e) === image) return `data:${e.mediaType};base64,${e.data}`;
      throw notFound("Image");
    },
    "imports.start": (s, { project_id: p, preview_id, images = [], write_notes }) => start(s, p, preview_id, images, write_notes === undefined ? undefined : !!write_notes),
    "imports.get": (s, { project_id: p, id }) => ({
      ...status(s, getRound(s, p, id)),
      files: s.db.all<{ text: string }>("SELECT text FROM chat_import_events WHERE import_id = ? AND kind = 'file' ORDER BY part, seq", id).map((r) => r.text),
    }),
    "imports.stop": (s, { project_id: p, id }) => {
      const row = getRound(s, p, id);
      const run = running(s).get(id);
      if (run) run.stop = true;
      return status(s, row);
    },
    "imports.continue": (s, { project_id: p, id }) => resume(s, p, getRound(s, p, id)),
    "links.check": async (s, { project_id: p, id }) => shown(await check(s, p, id)),
    /** Takes back the newest update (or the import itself, when there was no update yet). */
    "links.undo": async (s, { project_id: p, id }) => {
      const link = getLink(s, p, id);
      const row = lastRound(s, link.id);
      if (!row) throw invalid("There is nothing to take back");
      if (row.from_byte === 0) throw invalid("This is the first import. Use Delete to remove it.");
      await settle(s, row.id);
      createBackup(s, "before-import");
      const gone = takeBack(s, row);
      const prev = lastRound(s, link.id);
      s.db.run("UPDATE chat_links SET next_byte = ?, synced_at = ? WHERE id = ?", row.from_byte, prev?.created_at ?? null, link.id);
      s.log(USER, p, "chat.undo_update", { type: "chat", id: link.id }, gone);
      s.emit({ topic: "projects", project_id: p });
      return gone;
    },
    /** Removes everything the import added to Brimtail. The chat itself and copied files are never touched. */
    "links.delete": async (s, { project_id: p, id }) => {
      const link = getLink(s, p, id);
      const rows = s.db.all<Round>("SELECT * FROM chat_imports WHERE link_id = ? ORDER BY created_at DESC, rowid DESC", link.id);
      for (const r of rows) await settle(s, r.id);
      createBackup(s, "before-import");
      const sum = { memories: 0, kept: 0, restored: 0, images: 0 };
      for (const r of rows) for (const [k, n] of Object.entries(takeBack(s, r))) sum[k as keyof typeof sum] += n;
      disconnect(s, link);
      s.db.run("DELETE FROM chat_links WHERE id = ?", link.id);
      s.log(USER, p, "chat.delete", { type: "chat", id: link.id }, sum);
      s.emit({ topic: "projects", project_id: p });
      return sum;
    },
  };
  return { admin, check, start, status, ticketOf, shown };
}

/** The ids the CLIs gave the runs Brimtail started: those chats are never offered. */
const ownRuns = (s: Studio) =>
  new Set(s.db.all<{ c: string }>("SELECT cli_session c FROM managed_runs WHERE cli_session IS NOT NULL UNION SELECT cli_session FROM sessions WHERE managed = 1 AND cli_session IS NOT NULL").map((r) => r.c.toLowerCase()));

function roots() {
  const home = process.env.BRIMTAIL_AGENT_HOME ?? os.homedir();
  return { claude: path.join(home, ".claude"), codex: path.join(home, ".codex") };
}
export const appHooks: Hooks = {}; // filled in by notes.ts
export const chats = createChatAdmin(
  {
    list: (s) => listChats(roots(), ownRuns(s)),
    read: (id, endByte, fromByte) => readChat(id, { roots: roots(), endByte, fromByte }),
    size: (id) => chatSize(id, roots()),
    image: (id, offset, hash) => readImage(id, roots(), offset, hash),
  },
  appHooks,
);

// ---------- reading what was imported ----------

const clip = (t: string, at: number, n = 240) => {
  const from = Math.max(0, at - 60);
  const cut = t.slice(from, from + n).replace(/\s+/g, " ").trim();
  return `${from ? "…" : ""}${cut}${from + n < t.length ? "…" : ""}`;
};

/** Finds text in the chats connected to this project, newest first. `ref` opens the place it was said. */
export function searchChats(s: Studio, projectId: string, query: string, opts: { link?: string; limit?: number } = {}) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!words.length) throw invalid("Say what to look for");
  const like = words.map(() => "lower(e.text) LIKE ? ESCAPE '\\'").join(" AND ");
  const rows = s.db.all<any>(
    `SELECT e.rowid ref, e.kind, e.text, l.name chat FROM chat_import_events e JOIN chat_imports i ON i.id = e.import_id JOIN chat_links l ON l.id = i.link_id
      WHERE i.project_id = ? ${opts.link ? "AND l.id = ?" : ""} AND e.kind IN ('user','agent','summary') AND ${like} ORDER BY e.rowid DESC LIMIT ?`,
    projectId, ...(opts.link ? [opts.link] : []), ...words.map((w) => `%${w.replace(/[\\%_]/g, "\\$&")}%`), Math.min(opts.limit ?? 20, 50),
  );
  return rows.map((r) => ({ ref: r.ref, chat: r.chat, said_by: r.kind, text: clip(r.text, r.text.toLowerCase().indexOf(words[0]!)) }));
}

/** A stretch of a connected chat, in order: from its start, after `after`, or around `around`. */
export function readLinked(s: Studio, projectId: string, linkId: string | null, at: { after?: number; around?: number; limit?: number; max?: number } = {}) {
  const limit = Math.min(at.limit ?? 40, 100);
  const max = at.max ?? 20_000;
  const from = `FROM chat_import_events e JOIN chat_imports i ON i.id = e.import_id WHERE i.project_id = ? AND i.link_id = ? AND e.kind IN ('user','agent','summary','image','file')`;
  if (at.around !== undefined) {
    const hit = s.db.get<{ link_id: string }>("SELECT i.link_id FROM chat_import_events e JOIN chat_imports i ON i.id = e.import_id WHERE i.project_id = ? AND e.rowid = ?", projectId, at.around);
    if (!hit) throw notFound("That place in the chat");
    linkId = hit.link_id;
  }
  const link = getLink(s, projectId, linkId ?? "");
  let after = at.after ?? 0;
  if (at.around !== undefined) after = (s.db.all<{ r: number }>(`SELECT e.rowid r ${from} AND e.rowid <= ? ORDER BY e.rowid DESC LIMIT 6`, projectId, link.id, at.around).at(-1)?.r ?? 1) - 1;
  const rows = s.db.all<any>(`SELECT e.rowid ref, e.kind, e.text ${from} AND e.rowid > ? ORDER BY e.rowid LIMIT ?`, projectId, link.id, after, limit + 1);
  return {
    link_id: link.id, chat: link.name,
    entries: rows.slice(0, limit).map((r) => ({ ref: r.ref, kind: r.kind, text: r.text.length > max ? `${r.text.slice(0, max)}… [${r.text.length - max} more characters]` : r.text })),
    next: rows.length > limit ? rows[limit - 1].ref : null,
  };
}
