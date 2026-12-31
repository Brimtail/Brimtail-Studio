// Reads Claude Code and Codex chat files for "Connect existing chat".
// listChats reads only the start and end of each file (for its name); readChat reads one picked
// chat, line by line. Nothing here writes, saves or sends anything. The files are data: nothing
// in them is ever run or treated as an instruction. Callers pass the folders, so tests use samples.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { PATTERNS } from "../secrets.js";

export type ChatSource = "claude" | "codex";
/** The .claude and .codex folders. */
export interface ChatRoots {
  claude?: string;
  codex?: string;
}
export interface ChatListing {
  id: string;
  source: ChatSource;
  name: string;
  folder: string;
  updatedAt: string;
  bytes: number;
}
export interface ChatEvent {
  kind: "user" | "agent" | "summary" | "title" | "file" | "image" | "skipped";
  at: string;
  /** For "skipped": why. For "image": its hash. */
  text?: string;
  path?: string;
  mediaType?: string;
  data?: string;
  /** Where the line starts, in bytes (uncompressed bytes for .zst chats). */
  offset: number;
  /** How many passwords or keys were replaced in this event. */
  redacted?: number;
}

const START = 128 * 1024;
/** A chat without a name or first message in its first 128 KB gets one longer look at its start. */
const LONG_START = 1024 * 1024;
const TAIL = 64 * 1024;

// ---------- passwords and keys ----------

const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const REDACTIONS = PATTERNS.map((p) => new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : `${p.re.flags}g`));
export const LEFT_OUT = "[password or key left out]";
/** "My password is …": said in a sentence, so the assignment patterns miss it. */
const SPOKEN = /\b(?:password|passwd|pwd|passcode|secret|api[ _-]?key|access[ _-]?token)\s+(?:is|was)(?:\s*[:=]\s*|\s+)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi;

/** Replaces anything that looks like a credential. Always on, whatever the blocker setting says. */
export function redact(input: string): { text: string; count: number } {
  let count = 0;
  const hit = () => (count++, LEFT_OUT);
  // Sentences go before the key patterns, so a marker is never matched a second time.
  let text = input.replace(KEY_BLOCK, hit).replace(SPOKEN, hit);
  for (const re of REDACTIONS) text = text.replace(re, hit);
  return { text, count };
}

// ---------- finding chat files (names only) ----------

interface ChatFile {
  id: string;
  source: ChatSource;
  file: string;
}

/** Links are left out: a Dirent for one is neither a file nor a folder. */
function entries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** A Codex chat keeps its id when Codex archives or compresses it, so a connected chat stays connected. */
const chatId = (source: ChatSource, root: string, file: string) =>
  createHash("sha256").update(`${source}\0${source === "codex" ? path.basename(file).replace(/\.zst$/, "") : path.relative(root, file)}`).digest("hex").slice(0, 32);

function chatFiles(roots: ChatRoots): ChatFile[] {
  const out: ChatFile[] = [];
  const add = (source: ChatSource, root: string, file: string) => out.push({ id: chatId(source, root, file), source, file });
  if (roots.claude) {
    const base = path.join(roots.claude, "projects");
    for (const dir of entries(base)) {
      if (!dir.isDirectory()) continue;
      for (const f of entries(path.join(base, dir.name))) {
        // agent-*.jsonl are helper runs inside another chat.
        if (f.isFile() && f.name.endsWith(".jsonl") && !f.name.startsWith("agent-")) add("claude", roots.claude, path.join(base, dir.name, f.name));
      }
    }
  }
  if (roots.codex) {
    const walk = (dir: string, depth: number) => {
      for (const e of entries(dir)) {
        const full = path.join(dir, e.name);
        if (e.isDirectory() && depth < 3) walk(full, depth + 1);
        else if (e.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(e.name)) add("codex", roots.codex!, full);
      }
    };
    walk(path.join(roots.codex, "sessions"), 0);
    walk(path.join(roots.codex, "archived_sessions"), 0);
  }
  return out;
}

// ---------- reading ----------

function open(file: string, endByte?: number, rawLimit?: number, start = 0): NodeJS.ReadableStream & { destroy(): void } {
  if (!file.endsWith(".zst")) return fs.createReadStream(file, { start, ...(endByte === undefined ? {} : { end: Math.max(0, endByte - 1) }) });
  const make = (zlib as any).createZstdDecompress;
  if (!make) throw new Error("This chat is compressed and this version of Node can't open it.");
  // Compressed chats are finished ones, so endByte (a size on disk) doesn't apply.
  const raw = fs.createReadStream(file, rawLimit ? { end: rawLimit - 1 } : {});
  const out = make();
  raw.on("error", (e) => out.destroy(e));
  out.on("close", () => raw.destroy());
  return raw.pipe(out);
}

async function* lines(file: string, endByte?: number, start = 0): AsyncGenerator<{ offset: number; line: string }> {
  if (endByte !== undefined && endByte <= 0) return;
  const stream = open(file, endByte, undefined, start);
  let parts: Buffer[] = [];
  let offset = start;
  let size = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let from = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
        parts.push(chunk.subarray(from, nl));
        size += nl - from;
        yield { offset, line: Buffer.concat(parts).toString("utf8") };
        offset += size + 1;
        parts = [];
        size = 0;
        from = nl + 1;
      }
      parts.push(chunk.subarray(from));
      size += chunk.length - from;
    }
    if (size) yield { offset, line: Buffer.concat(parts).toString("utf8") };
  } finally {
    stream.destroy();
  }
}

function parse(line: string): any {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

// ---------- what a line says ----------

const CLAUDE_META = /^\s*(<command-|<local-command|<bash-|<task-notification|Caveat: |\[Request interrupted)/;
const CODEX_META = /^\s*(<environment_context|<user_instructions|<permissions|<turn_aborted|<subagent|<INSTRUCTIONS|# AGENTS\.md instructions)/;
const clean = (t: unknown) => String(t ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();

const blocks = (content: unknown): any[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.filter((b) => b && typeof b === "object") : [];

/** The item of a Codex "item_completed" line, or null. */
const completed = (o: any) => (o.type === "event_msg" && o.payload?.type === "item_completed" ? (o.payload.item ?? null) : null);

/** By line offset: the texts of a response_item that a completed message also has. Shown once. */
type Copies = Map<number, string[]>;

/** What a Codex line says as a message, block by block, and on which of the two kinds of line. */
function spoken(o: any): { user: boolean; item: boolean; texts: string[] } | null {
  const done = completed(o);
  const p = done ?? (o.type === "response_item" && o.payload?.type === "message" ? o.payload : null);
  const user = done ? done.type === "UserMessage" : p?.role === "user";
  if (!p || (!user && (done ? done.type !== "AgentMessage" : p.role !== "assistant"))) return null;
  const texts = blocks(p.content)
    .map((b) => (typeof b.text === "string" ? clean(b.text) : ""))
    .filter((t) => t && !(user && CODEX_META.test(t)));
  return { user, item: !!done, texts };
}

/** The words a person typed on this line, or "". */
function typed(source: ChatSource, o: any): string {
  if (source === "claude") {
    if (o.type !== "user" || o.isMeta || o.isSidechain || o.isCompactSummary) return "";
    return blocks(o.message?.content)
      .filter((b) => b.type === "text")
      .map((b) => clean(b.text))
      .filter((t) => t && !CLAUDE_META.test(t))
      .join("\n");
  }
  const said = spoken(o);
  return said?.user ? said.texts.join("\n") : "";
}

type Piece = Omit<ChatEvent, "at" | "offset" | "redacted">;
const skipped = (why: string): Piece => ({ kind: "skipped", text: why });
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function claudePieces(o: any): Piece[] {
  if (o.type === "custom-title") return [{ kind: "title", text: String(o.customTitle ?? "") }];
  if (o.type === "ai-title") return [{ kind: "title", text: String(o.aiTitle ?? "") }];
  if (o.type === "summary") return [{ kind: "summary", text: String(o.summary ?? "") }];
  if (o.type !== "user" && o.type !== "assistant") return [skipped("internal")];
  if (o.isSidechain) return [skipped("sidechain")];
  if (o.isMeta) return [skipped("meta")];
  if (o.isCompactSummary) return [{ kind: "summary", text: blocks(o.message?.content).map((b) => b.text ?? "").join("\n") }];
  const out: Piece[] = [];
  let why = "internal";
  for (const b of blocks(o.message?.content)) {
    if (b.type === "text") {
      const text = clean(b.text);
      if (!text) continue;
      if (o.type === "user" && CLAUDE_META.test(text)) why = "meta";
      else out.push({ kind: o.type === "user" ? "user" : "agent", text });
    } else if (b.type === "image" && b.source?.type === "base64") {
      out.push({ kind: "image", mediaType: String(b.source.media_type ?? ""), data: String(b.source.data ?? "") });
    } else if (b.type === "tool_use") {
      const file = b.input?.file_path ?? b.input?.notebook_path;
      if (EDITS.has(b.name) && typeof file === "string") out.push({ kind: "file", path: file });
      else why = "tool";
    } else if (b.type === "thinking" || b.type === "redacted_thinking") why = "thinking";
    else if (b.type === "tool_result") {
      // A tool's words stay out; its screenshots come along.
      why = "tool";
      for (const r of blocks(b.content)) {
        if (r.type === "image" && r.source?.type === "base64") out.push({ kind: "image", mediaType: String(r.source.media_type ?? ""), data: String(r.source.data ?? "") });
      }
    }
  }
  return out.length ? out : [skipped(why)];
}

function codexItem(item: any): Piece[] {
  if (item.type === "FileChange") {
    const files = Object.keys(item.changes ?? {}).map((file): Piece => ({ kind: "file", path: file }));
    return files.length ? files : [skipped("tool")];
  }
  if (item.type === "Reasoning") return [skipped("thinking")];
  if (item.type !== "UserMessage" && item.type !== "AgentMessage") return [skipped(["CommandExecution", "McpToolCall", "ImageView"].includes(item.type) ? "tool" : "internal")];
  const user = item.type === "UserMessage";
  const out: Piece[] = [];
  for (const b of blocks(item.content)) {
    if (typeof b.text !== "string") continue;
    const text = clean(b.text);
    if (text && !(user && CODEX_META.test(text))) out.push({ kind: user ? "user" : "agent", text });
  }
  return out.length ? out : [skipped("meta")];
}

function codexPieces(o: any, copies: string[]): Piece[] {
  const p = o.payload ?? {};
  if (o.type === "compacted") return p.message ? [{ kind: "summary", text: String(p.message) }] : [skipped("internal")];
  const item = completed(o);
  if (item) return codexItem(item);
  if (o.type !== "response_item") return [skipped("internal")];
  if (p.type === "reasoning") return [skipped("thinking")];
  if (p.type === "function_call" || p.type === "custom_tool_call") {
    const input = String(p.input ?? p.arguments ?? "");
    // Inside JSON arguments a patch's line breaks are the two characters \n.
    const files = [...input.matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+?)(?=\\n|\\r|\r|\n|"|$)/g)].map((m): Piece => ({ kind: "file", path: m[1]!.trim() }));
    return files.length ? files : [skipped("tool")];
  }
  if (p.type !== "message") return [skipped(/_output$|_call$/.test(String(p.type)) ? "tool" : "internal")];
  if (p.role !== "user" && p.role !== "assistant") return [skipped("meta")];
  const out: Piece[] = [];
  // Pictures are only known from these lines, so they're kept when the words come from elsewhere.
  let repeat = false;
  for (const b of blocks(p.content)) {
    if (typeof b.text === "string") {
      const text = clean(b.text);
      const copy = copies.indexOf(text);
      if (copy !== -1) {
        copies.splice(copy, 1);
        repeat = true;
        continue;
      }
      if (text && !(p.role === "user" && CODEX_META.test(text))) out.push({ kind: p.role === "user" ? "user" : "agent", text });
    } else if (b.type === "input_image") {
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(b.image_url ?? ""));
      if (m) out.push({ kind: "image", mediaType: m[1], data: m[2] });
    }
  }
  return out.length ? out : [skipped(repeat ? "repeat" : "meta")];
}

// ---------- rewound branches ----------

/**
 * Offsets of the lines the user took back. A line is only dropped when that is clear; when the
 * file doesn't say (for example across a compaction), it is kept.
 */
async function rewound(source: ChatSource, file: string, endByte?: number): Promise<{ dropped: Set<number>; copies: Copies }> {
  const dropped = new Set<number>();
  const copies: Copies = new Map();
  if (source === "codex") {
    // One message can be on two lines (response_item and item_completed). They are paired one to
    // one by their words, inside one turn only, so an unpaired message is never lost.
    const turns: number[][] = [];
    let waiting: { user: boolean; item: boolean; text: string; offset: number }[] = [];
    for await (const { offset, line } of lines(file, endByte)) {
      const o = parse(line);
      if (!o) continue;
      if (o.type === "event_msg" && o.payload?.type === "thread_rolled_back") {
        const n = Number(o.payload.num_turns);
        if (n > 0) for (const turn of turns.splice(-n)) for (const at of turn) dropped.add(at);
        waiting = [];
        continue;
      }
      const said = spoken(o);
      const alone: typeof waiting = [];
      let paired = false;
      for (const text of said?.texts ?? []) {
        const i = waiting.findIndex((w) => w.user === said!.user && w.item !== said!.item && w.text === text);
        if (i === -1) {
          alone.push({ user: said!.user, item: said!.item, text, offset });
          continue;
        }
        const at = said!.item ? waiting[i]!.offset : offset;
        copies.set(at, [...(copies.get(at) ?? []), text]);
        waiting.splice(i, 1);
        paired = true;
      }
      if (said?.user && said.texts.length && !paired) {
        turns.push([offset]);
        waiting = [];
      } else turns[turns.length - 1]?.push(offset);
      waiting.push(...alone);
    }
    return { dropped, copies };
  }
  // Claude: lines form a tree. Editing an earlier message starts a second typed message under the
  // same earlier line; the older one and everything under it was taken back.
  const nodes: { uuid: string; parent: string | null; talk: boolean; typed: boolean; offset: number }[] = [];
  for await (const { offset, line } of lines(file, endByte)) {
    const o = parse(line);
    if (!o || typeof o.uuid !== "string" || o.isSidechain) continue;
    const parent = o.parentUuid ?? o.logicalParentUuid;
    nodes.push({ uuid: o.uuid, parent: typeof parent === "string" ? parent : null, talk: o.type === "user" || o.type === "assistant", typed: !!typed("claude", o), offset });
  }
  const byId = new Map(nodes.map((n) => [n.uuid, n]));
  /** The nearest earlier line that is part of the talk (skips attachments and system lines). */
  const above = (uuid: string | null) => {
    const seen = new Set<string>();
    while (uuid && !seen.has(uuid)) {
      seen.add(uuid);
      const n = byId.get(uuid);
      if (!n || n.talk) return n?.uuid ?? null;
      uuid = n.parent;
    }
    return null;
  };
  const latest = new Map<string, string>();
  for (const n of nodes) {
    const up = n.typed ? above(n.parent) : null;
    if (up) latest.set(up, n.uuid);
  }
  const gone = new Set<string>();
  // Parents are written before their children, so one pass in file order is enough.
  for (const n of nodes) {
    const up = n.typed ? above(n.parent) : null;
    if ((up && latest.get(up) !== n.uuid) || (n.parent && gone.has(n.parent))) {
      gone.add(n.uuid);
      dropped.add(n.offset);
    }
  }
  return { dropped, copies };
}

/**
 * Everything in one picked chat, in file order. endByte pins the size seen at preview, so a chat
 * that is still growing gives the same result again; fromByte continues a stopped import.
 */
export async function* readChat(id: string, opts: { roots: ChatRoots; fromByte?: number; endByte?: number }): AsyncGenerator<ChatEvent> {
  const chat = chatFiles(opts.roots).find((c) => c.id === id);
  if (!chat) throw new Error("That chat is no longer there.");
  const { dropped, copies } = await rewound(chat.source, chat.file, opts.endByte);
  const from = opts.fromByte ?? 0;
  const images = new Set<string>();
  const files = new Set<string>();
  for await (const { offset, line } of lines(chat.file, opts.endByte)) {
    if (!line.trim()) continue;
    const o = parse(line);
    const at = typeof o?.timestamp === "string" ? o.timestamp : "";
    const pieces = !o ? [skipped("unreadable")] : dropped.has(offset) ? [skipped("rewound")] : chat.source === "claude" ? claudePieces(o) : codexPieces(o, [...(copies.get(offset) ?? [])]);
    for (let piece of pieces) {
      // Repeats are tracked from the start of the file, also when continuing part way.
      if (piece.kind === "image") {
        const hash = createHash("sha256").update(piece.data!).digest("hex");
        piece = images.has(hash) ? skipped("duplicate_image") : { ...piece, text: hash };
        images.add(hash);
      } else if (piece.kind === "file") {
        if (files.has(piece.path!)) continue;
        files.add(piece.path!);
      }
      if (offset < from) continue;
      const event: ChatEvent = { ...piece, at, offset };
      if (event.kind !== "skipped" && event.kind !== "image") {
        for (const key of ["text", "path"] as const) {
          if (event[key] === undefined) continue;
          const r = redact(event[key]);
          event[key] = r.text;
          if (r.count) event.redacted = (event.redacted ?? 0) + r.count;
        }
      }
      yield event;
    }
  }
}

/** One picture, straight from its line, so looking through hundreds of them stays quick. Null: not there. */
export async function readImage(id: string, roots: ChatRoots, offset: number, hash: string): Promise<{ mediaType: string; data: string } | null> {
  const chat = chatFiles(roots).find((c) => c.id === id);
  if (!chat) throw new Error("That chat is no longer there.");
  const find = (pieces: Piece[]) => {
    const p = pieces.find((x) => x.kind === "image" && createHash("sha256").update(x.data!).digest("hex") === hash);
    return p ? { mediaType: p.mediaType!, data: p.data! } : null;
  };
  const pieces = (line: string) => {
    const o = parse(line);
    return !o ? [] : chat.source === "claude" ? claudePieces(o) : codexPieces(o, []);
  };
  for await (const l of lines(chat.file, undefined, chat.file.endsWith(".zst") ? 0 : offset)) {
    if (l.offset < offset) continue;
    return find(pieces(l.line));
  }
  return null;
}

/** The chat's size now, or null when its file is gone. */
export async function chatSize(id: string, roots: ChatRoots): Promise<number | null> {
  const chat = chatFiles(roots).find((c) => c.id === id);
  if (!chat) return null;
  return fs.promises.stat(chat.file).then((st) => st.size, () => null);
}

// ---------- the list ----------

/** The start and end of a file, as whole lines where possible. A compressed file gives its start only. */
async function ends(file: string, size: number, HEAD: number): Promise<{ head: string; tail: string }> {
  if (file.endsWith(".zst")) {
    // Never waits for a whole line: a first line can be huge.
    const chunks: Buffer[] = [];
    let got = 0;
    const stream = open(file, undefined, HEAD);
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        chunks.push(chunk);
        got += chunk.length;
        if (got >= HEAD) break;
      }
    } catch (e) {
      if (!got) throw e; // A cut-off compressed file still gives what was decoded.
    } finally {
      stream.destroy();
    }
    return { head: Buffer.concat(chunks).toString("utf8", 0, Math.min(got, HEAD)), tail: "" };
  }
  const handle = await fs.promises.open(file, "r");
  try {
    const read = async (at: number, length: number) => {
      const buf = Buffer.alloc(Math.max(0, length));
      const { bytesRead } = await handle.read(buf, 0, buf.length, at);
      return buf.toString("utf8", 0, bytesRead);
    };
    const head = await read(0, Math.min(size, HEAD));
    const tailAt = Math.max(head.length ? Math.min(size, HEAD) : 0, size - TAIL);
    return { head, tail: size > tailAt ? await read(tailAt, size - tailAt) : "" };
  } finally {
    await handle.close();
  }
}

const shortName = (t: string) => {
  const s = redact(t).text.replace(/\s+/g, " ").trim();
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
};

/** Codex keeps the names it shows in session_index.jsonl: {id, thread_name}. */
async function codexNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    for await (const { line } of lines(path.join(root, "session_index.jsonl"))) {
      const o = parse(line);
      if (typeof o?.id === "string" && typeof o.thread_name === "string") names.set(o.id, o.thread_name);
    }
  } catch {
    // No index: names come from the chats themselves.
  }
  return names;
}

/**
 * The folder a chat belongs to now. A project folder may have been renamed since the chat began, and
 * a chat's current folder moves around inside it. Claude names its own folder after the right one.
 */
function homeFolder(chat: ChatFile, seen: string[]): string {
  if (chat.source === "claude") {
    const name = path.basename(path.dirname(chat.file)).toLowerCase();
    for (const cwd of seen.toReversed())
      for (let d = cwd; ; d = path.dirname(d)) {
        if (d.replace(/[^a-z0-9]/gi, "-").toLowerCase() === name) return d;
        if (d === path.dirname(d)) break;
      }
    return seen[0] ?? "";
  }
  return seen.at(-1) ?? "";
}

/** How every automatic run Brimtail starts begins (managed.ts, buildPrompt). */
const BRIMTAIL_RUN = /^You are (?:Claude|Codex), working for the user in the \w+ Studio project "/;

/** The id the CLI itself uses for a chat: in the file's name. */
const cliId = (file: string) => /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/i.exec(file)?.[1] ?? "";

/** Null for a chat that isn't the user's own: a run Brimtail started, or a helper inside another chat. */
async function describe(chat: ChatFile, names: Map<string, string>, start = START): Promise<ChatListing | null> {
  const stat = await fs.promises.stat(chat.file);
  const { head, tail } = await ends(chat.file, stat.size, start);
  const titles: Record<string, string> = {};
  let first = "";
  const seen: string[] = [];
  let thread = cliId(chat.file);
  for (const [text, isHead] of [[head, true], [tail, false]] as const) {
    for (const line of text.split("\n")) {
      const o = parse(line);
      if (!o) continue;
      if (o.type === "custom-title") titles.custom = String(o.customTitle ?? "");
      else if (o.type === "ai-title") titles.ai = String(o.aiTitle ?? "");
      else if (o.type === "summary") titles.summary = String(o.summary ?? "");
      else if (o.type === "session_meta" && typeof o.payload?.id === "string") {
        thread = o.payload.id;
        if (o.payload.source && typeof o.payload.source === "object") return null; // a helper Codex started
      }
      if (isHead && !first) first = typed(chat.source, o);
      const cwd = o.cwd ?? o.payload?.cwd;
      if (typeof cwd === "string" && cwd) seen.push(cwd);
    }
  }
  let folder = homeFolder(chat, seen);
  if (!folder) {
    // A first line too long to read whole still shows its folder.
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(head);
    folder = m ? String(parse(`{"v":${m[1]}}`)?.v ?? "") : "";
  }
  if (BRIMTAIL_RUN.test(first)) return null;
  if (!first && start < LONG_START && stat.size > (chat.file.endsWith(".zst") ? 0 : start)) return describe(chat, names, LONG_START);
  const name = chat.source === "codex" ? names.get(thread) : titles.custom || titles.ai || titles.summary;
  return {
    id: chat.id,
    source: chat.source,
    name: shortName(name || first) || "Untitled chat",
    folder: redact(folder || (chat.source === "claude" ? path.basename(path.dirname(chat.file)) : "")).text,
    updatedAt: stat.mtime.toISOString(),
    bytes: stat.size,
  };
}

/**
 * The user's own chats on this PC, newest first. Reads the start and end of each file and nothing
 * else. Runs Brimtail started are left out: by their id (`own`) or by how they begin.
 */
export async function listChats(roots: ChatRoots, own: ReadonlySet<string> = new Set()): Promise<ChatListing[]> {
  const names = roots.codex ? await codexNames(roots.codex) : new Map<string, string>();
  const out: ChatListing[] = [];
  for (const chat of chatFiles(roots)) {
    if (own.has(cliId(chat.file))) continue;
    try {
      const d = await describe(chat, names);
      if (d) out.push(d);
    } catch {
      // Gone or unreadable since the folder was listed: leave it out.
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
