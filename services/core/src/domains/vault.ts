// Vault tools: smart lists (saved filters), the daily journal, the optional Markdown folder copy
// (so the vault also opens in Obsidian) and Canvas boards.
import fs from "node:fs";
import path from "node:path";
import type { Memory } from "@brimtail/shared-types";
import { AGENT_IDS, MEMORY_CATEGORIES, VERIFICATION } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { forbidden, invalid, notFound } from "../errors.js";
import { SYSTEM, USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { createMemory, listMemories, updateMemory } from "./memories.js";
import { syncProjectToLibrary } from "./library.js";

// ---------------- Smart lists ----------------

export interface SmartQuery {
  /** Words that must all appear in the title or text. */
  text?: string;
  category?: string;
  verification?: string;
  /** Who saved it: codex, claude, user or system. */
  agent?: string;
  /** Only what changed in the last N days. */
  since_days?: number;
  /** A group and everything inside it. */
  path?: string;
  /** A property: equal to a value, or at least a number (op ">="). */
  property?: { key: string; op?: "=" | ">="; value: string };
  pinned?: boolean;
  review_status?: string;
  include_archived?: boolean;
}

/** Ready-made lists everyone gets. */
export const PRESET_QUERIES: { id: string; name: string; query: SmartQuery }[] = [
  { id: "preset:unverified-decisions-codex-week", name: "Unverified decisions from Codex this week", query: { category: "architecture_decision", verification: "unverified", agent: "codex", since_days: 7 } },
  { id: "preset:unverified-decisions-claude-week", name: "Unverified decisions from Claude this week", query: { category: "architecture_decision", verification: "unverified", agent: "claude", since_days: 7 } },
  { id: "preset:repeated-mistakes", name: "Mistakes made 2+ times", query: { category: "lesson", property: { key: "repeats", op: ">=", value: "2" } } },
  { id: "preset:known-bugs", name: "Known bugs", query: { category: "known_bug" } },
  { id: "preset:waiting-review", name: "Waiting for your review", query: { review_status: "pending_review" } },
  { id: "preset:today", name: "Changed today", query: { since_days: 1 } },
];

export function cleanQuery(q: unknown): SmartQuery {
  if (!q || typeof q !== "object" || Array.isArray(q)) throw invalid("A smart list needs filters");
  const x = q as Record<string, any>;
  const out: SmartQuery = {};
  if (x.text != null && String(x.text).trim()) out.text = String(x.text).trim().slice(0, 300);
  if (x.category) {
    if (!(MEMORY_CATEGORIES as readonly string[]).includes(x.category)) throw invalid("Unknown category");
    out.category = x.category;
  }
  if (x.verification) {
    if (!(VERIFICATION as readonly string[]).includes(x.verification)) throw invalid("Unknown verification");
    out.verification = x.verification;
  }
  if (x.agent) {
    if (![...AGENT_IDS, "user", "system"].includes(x.agent)) throw invalid("agent must be codex, claude, user or system");
    out.agent = x.agent;
  }
  if (x.since_days != null && x.since_days !== "") {
    const n = Number(x.since_days);
    if (!Number.isFinite(n) || n <= 0 || n > 3650) throw invalid("since_days must be 1-3650");
    out.since_days = n;
  }
  if (x.path && String(x.path).trim()) out.path = String(x.path).trim().slice(0, 300);
  if (x.property?.key && String(x.property.key).trim()) {
    const op = x.property.op === ">=" ? ">=" : "=";
    out.property = { key: String(x.property.key).trim().slice(0, 40), op, value: String(x.property.value ?? "").slice(0, 300) };
  }
  if (x.pinned) out.pinned = true;
  if (x.review_status) {
    if (!["pending_review", "approved", "rejected"].includes(x.review_status)) throw invalid("Unknown review status");
    out.review_status = x.review_status;
  }
  if (x.include_archived) out.include_archived = true;
  return out;
}

/** The memories a smart list matches, newest first. */
export function runQuery(s: Studio, projectId: string, query: SmartQuery, opts: { forAgent?: boolean; limit?: number } = {}): Memory[] {
  const q = cleanQuery(query);
  let items = listMemories(s, projectId, {
    category: q.category,
    path: q.path,
    agent: q.agent,
    pinnedOnly: q.pinned,
    review_status: q.review_status,
    includeArchived: q.include_archived,
    // Agents never see what you rejected; you can list it on purpose.
    includeRejected: !opts.forAgent && q.review_status === "rejected",
    limit: 2000,
  });
  if (q.verification) items = items.filter((m) => m.verification === q.verification);
  if (q.since_days) {
    const since = new Date(Date.now() - q.since_days * 86_400_000).toISOString();
    items = items.filter((m) => m.updated_at >= since);
  }
  if (q.property) {
    const { key, op, value } = q.property;
    items = items.filter((m) => {
      const v = m.properties?.[key];
      if (v === undefined) return false;
      return op === ">=" ? Number(v) >= Number(value) : v.toLowerCase() === value.toLowerCase();
    });
  }
  if (q.text) {
    const ws = q.text.toLowerCase().split(/\s+/).filter(Boolean);
    items = items.filter((m) => {
      const hay = `${m.title}\n${m.locked ? "" : m.content}\n${m.tags.join(" ")}`.toLowerCase();
      return ws.every((w) => hay.includes(w));
    });
  }
  return items.slice(0, opts.limit ?? 300);
}

export function listQueries(s: Studio, projectId: string) {
  getProject(s, projectId);
  const mine = s.db
    .all<any>("SELECT id, name, query, created_by, updated_at FROM saved_queries WHERE project_id = ? ORDER BY name", projectId)
    .map((r) => ({ id: r.id, name: r.name, query: json<SmartQuery>(r.query, {}), created_by: r.created_by, preset: false }));
  return [...mine, ...PRESET_QUERIES.map((p) => ({ ...p, created_by: "brimtail", preset: true }))];
}

export function saveQuery(s: Studio, projectId: string, input: { id?: string; name: string; query: unknown }, a: Actx = USER) {
  getProject(s, projectId);
  const name = String(input.name ?? "").trim().slice(0, 120);
  if (!name) throw invalid("Give the smart list a name");
  const query = cleanQuery(input.query);
  const t = now();
  if (input.id) {
    const r = s.db.run("UPDATE saved_queries SET name = ?, query = ?, updated_at = ? WHERE id = ? AND project_id = ?", name, JSON.stringify(query), t, input.id, projectId);
    if (!Number(r.changes)) throw notFound("Smart list");
    s.emit({ topic: "memories", project_id: projectId });
    return { id: input.id, name, query };
  }
  const id = newId("sq");
  s.db.run("INSERT INTO saved_queries (id, project_id, name, query, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)", id, projectId, name, JSON.stringify(query), a.actor, t, t);
  s.log(a, projectId, "query.save", { type: "query", id }, { name });
  s.emit({ topic: "memories", project_id: projectId });
  return { id, name, query };
}

export function deleteQuery(s: Studio, projectId: string, id: string, a: Actx = USER) {
  const r = s.db.run("DELETE FROM saved_queries WHERE id = ? AND project_id = ?", id, projectId);
  if (!Number(r.changes)) throw notFound("Smart list");
  s.log(a, projectId, "query.delete", { type: "query", id });
  s.emit({ topic: "memories", project_id: projectId });
}

/** Runs a saved list (or a preset) by id. */
export function runSavedQuery(s: Studio, projectId: string, id: string, opts: { forAgent?: boolean } = {}) {
  const preset = PRESET_QUERIES.find((p) => p.id === id);
  if (preset) return runQuery(s, projectId, preset.query, opts);
  const r = s.db.get<any>("SELECT query FROM saved_queries WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Smart list");
  return runQuery(s, projectId, json<SmartQuery>(r.query, {}), opts);
}

// ---------------- Daily journal ----------------

/** Start and end (ISO) of a local calendar day "YYYY-MM-DD" on this PC. */
function dayRange(date: string): [string, string] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw invalid("date must be YYYY-MM-DD");
  const [y, m, d] = date.split("-").map(Number);
  const start = new Date(y, m - 1, d);
  const end = new Date(y, m - 1, d + 1);
  return [start.toISOString(), end.toISOString()];
}

export const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const WHO: Record<string, string> = { codex: "Codex", claude: "Claude", user: "you", system: "Brimtail" };

/** What happened in the project that day, from real records. Null when nothing did. */
export function journalText(s: Studio, projectId: string, date: string): { title: string; content: string } | null {
  const [from, to] = dayRange(date);
  const done = s.db.all<any>("SELECT title, assigned_agent FROM tasks WHERE project_id = ? AND kind <> 'review' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at", projectId, from, to);
  const created = s.db.all<any>("SELECT title, assigned_agent FROM tasks WHERE project_id = ? AND kind <> 'review' AND created_at >= ? AND created_at < ? ORDER BY created_at", projectId, from, to);
  const reviews = s.db.all<any>(
    "SELECT e.actor, e.details, t.title FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.project_id = ? AND e.kind = 'review' AND e.created_at >= ? AND e.created_at < ?",
    projectId,
    from,
    to,
  );
  const decided = s.db.all<any>("SELECT title, answer FROM decisions WHERE project_id = ? AND status = 'answered' AND answered_at >= ? AND answered_at < ?", projectId, from, to);
  const mems = s.db.all<any>(
    "SELECT title, path, category FROM memories WHERE project_id = ? AND created_at >= ? AND created_at < ? AND path NOT IN ('Chats','Journal') AND archived = 0 ORDER BY created_at",
    projectId,
    from,
    to,
  );
  const chats = s.db.all<any>(
    "SELECT c.title, SUM(m.sender = 'user') mine, SUM(m.sender <> 'user') others FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.project_id = ? AND m.created_at >= ? AND m.created_at < ? GROUP BY c.id ORDER BY MIN(m.created_at)",
    projectId,
    from,
    to,
  );
  if (!done.length && !created.length && !reviews.length && !decided.length && !mems.length && !chats.length) return null;
  const lessons = mems.filter((m) => String(m.path).startsWith("Skills/"));
  const others = mems.filter((m) => !String(m.path).startsWith("Skills/"));
  const verdicts = reviews.map((r) => json<any>(r.details, {}).verdict).filter((v) => v && v !== "requested");
  const lines = [`What happened in this project on ${date}, written by Brimtail from the records.`, ""];
  const section = (title: string, items: string[]) => items.length && lines.push(`## ${title}`, ...items.map((x) => `- ${x}`), "");
  section("Finished", done.map((t) => `${t.title}${t.assigned_agent ? ` (${WHO[t.assigned_agent] ?? t.assigned_agent})` : ""}`));
  section("New tasks", created.map((t) => `${t.title}${t.assigned_agent ? ` (${WHO[t.assigned_agent] ?? t.assigned_agent})` : ""}`));
  if (verdicts.length)
    section("Reviews", [
      `${verdicts.filter((v) => v === "approved").length} approved, ${verdicts.filter((v) => v === "changes_requested").length} sent back for changes`,
    ]);
  section("Your decisions", decided.map((d) => `${d.title}: ${d.answer ?? ""}`.trim()));
  section("Learned", lessons.map((m) => `[[${m.title}]] (${String(m.path).slice(7)})`));
  section("Memories saved", others.map((m) => `[[${m.title}]]`));
  section("Chats", chats.map((c) => `${c.title}: ${Number(c.mine)} from you, ${Number(c.others)} from the agents and Brimtail`));
  return { title: `Journal: ${date}`, content: lines.join("\n").trim() };
}

/** Writes (or updates) the journal memory for that day. */
export function refreshJournal(s: Studio, projectId: string, date = localDate()): string | null {
  const j = journalText(s, projectId, date);
  if (!j) return null;
  const cur = s.db.get<any>("SELECT id, title, content FROM memories WHERE project_id = ? AND path = 'Journal' AND json_extract(properties, '$.journal_date') = ?", projectId, date);
  if (!cur) {
    const { memory } = createMemory(s, projectId, { title: j.title, content: j.content, category: "progress", verification: "confirmed", path: "Journal", properties: { journal_date: date } }, SYSTEM);
    return memory.id;
  }
  if (cur.content !== j.content) updateMemory(s, projectId, cur.id, { content: j.content }, SYSTEM);
  return cur.id;
}

// ---------------- Markdown folder copy ----------------

export function getSync(s: Studio, projectId: string) {
  const r = s.db.get<any>("SELECT dir, enabled, last_sync, last_error, manifest FROM vault_sync WHERE project_id = ?", projectId);
  return r ? { dir: r.dir, enabled: !!r.enabled, last_sync: r.last_sync, last_error: r.last_error, files: Object.keys(json(r.manifest, {})).length } : { dir: "", enabled: false, last_sync: null, last_error: null, files: 0 };
}

/** Only you choose the folder (agents can't), and it has to exist already. */
export function setSync(s: Studio, projectId: string, input: { dir: string; enabled: boolean }, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user sets up the folder copy");
  getProject(s, projectId);
  const dir = String(input.dir ?? "").trim();
  if (input.enabled) {
    if (!dir || !path.isAbsolute(dir)) throw invalid("Choose a full folder path, e.g. C:\\Users\\you\\Documents\\BrimtailVault");
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw invalid("That folder doesn't exist. Create it first.");
  }
  const cur = s.db.get<any>("SELECT dir FROM vault_sync WHERE project_id = ?", projectId);
  // A new folder starts a new list of files Brimtail wrote.
  if (cur) s.db.run("UPDATE vault_sync SET dir = ?, enabled = ?, manifest = CASE WHEN dir = ? THEN manifest ELSE '{}' END WHERE project_id = ?", dir, input.enabled ? 1 : 0, dir, projectId);
  else s.db.run("INSERT INTO vault_sync (project_id, dir, enabled) VALUES (?,?,?)", projectId, dir, input.enabled ? 1 : 0);
  s.log(a, projectId, "vault.sync_settings", { type: "project", id: projectId }, { enabled: !!input.enabled });
  if (input.enabled) syncVault(s, projectId);
  return getSync(s, projectId);
}

const safeName = (x: string) => x.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/\s+/g, " ").replace(/[. ]+$/, "").trim().slice(0, 100) || "untitled";
const yamlStr = (v: string) => JSON.stringify(v);

/** One memory as an Obsidian-friendly Markdown file. Locked notes stay locked: no text is written. */
export function memoryMarkdown(m: Memory): string {
  const fm = [
    "---",
    `brimtail_id: ${m.id}`,
    `category: ${m.category}`,
    `verification: ${m.verification}`,
    `source: ${m.source_agent}`,
    `created: ${m.created_at}`,
    `updated: ${m.updated_at}`,
    ...(m.tags.length ? [`tags: [${m.tags.map(yamlStr).join(", ")}]`] : []),
    ...Object.entries(m.properties ?? {}).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : yamlStr(k)}: ${yamlStr(v)}`),
    ...(m.locked ? ["locked: true"] : []),
    "---",
    "",
  ];
  return fm.join("\n") + `# ${m.title}\n\n${m.content}\n`;
}

// A manifest path may since have been replaced with an unrelated note or link.
function exportedNote(file: string, id: string, body?: string): "foreign" | "updated" | "owned" {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) return "foreign";
  // Verify and update through the same handle so a path swap cannot redirect a write.
  const fd = fs.openSync(file, body === undefined ? "r" : "r+");
  try {
    const opened = fs.fstatSync(fd);
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1) return "foreign";
    const text = fs.readFileSync(fd, "utf8");
    if (!text.startsWith(`---\nbrimtail_id: ${id}\n`)) return "foreign";
    if (body === undefined || body === text) return "owned";
    const bytes = Buffer.from(body);
    for (let offset = 0; offset < bytes.length;) {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
    }
    fs.ftruncateSync(fd, bytes.length);
    return "updated";
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes the vault into the folder (one file per memory, groups as sub-folders). One way only:
 * Brimtail → folder. Files Brimtail didn't write are never touched; its own old files are removed.
 */
export function syncVault(s: Studio, projectId: string): { written: number; removed: number } {
  const row = s.db.get<any>("SELECT dir, enabled, manifest FROM vault_sync WHERE project_id = ?", projectId);
  if (!row?.enabled || !row.dir) return { written: 0, removed: 0 };
  const root = path.resolve(row.dir);
  const old = json<Record<string, string>>(row.manifest, {});
  const next: Record<string, string> = {};
  const used = new Set<string>();
  let written = 0;
  let removed = 0;
  function removePrevious(id: string, rel: string) {
    const file = path.resolve(root, rel);
    if (file.startsWith(root + path.sep) && exportedNote(file, id) === "owned") {
      fs.rmSync(file);
      removed++;
    }
  }
  try {
    for (const m of listMemories(s, projectId, { limit: 100_000 })) {
      const folder = (m.path ?? "").split("/").filter(Boolean).map(safeName);
      const base = path.join(...folder, safeName(m.title));
      const alternate = `${base} (${m.id.slice(-6)})`;
      const previous = old[m.id];
      const reuse = previous === `${base}.md` || (previous?.startsWith(alternate) &&
        /^(?:-\d+)?\.md$/.test(previous.slice(alternate.length)));
      const body = memoryMarkdown(m);
      for (let i = reuse ? -1 : 0; ; i++) {
        const rel = i === -1 ? previous : i === 0 ? `${base}.md` : `${alternate}${i === 1 ? "" : "-" + i}.md`;
        if (used.has(rel.toLowerCase())) continue;
        const file = path.resolve(root, rel);
        if (!file.startsWith(root + path.sep)) break; // never outside the folder
        if (fs.lstatSync(file, { throwIfNoEntry: false })) {
          if (previous !== rel) continue;
          const result = exportedNote(file, m.id, body);
          if (result === "foreign") continue;
          if (result === "updated") written++;
        } else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          try {
            fs.writeFileSync(file, body, { flag: "wx" });
          } catch (e: any) {
            if (e.code === "EEXIST") continue;
            throw e;
          }
          written++;
        }
        used.add(rel.toLowerCase());
        next[m.id] = rel;
        // Finish this move before a later failure can replace its old manifest entry.
        if (previous && previous !== rel) removePrevious(m.id, previous);
        break;
      }
    }
    // Only a complete pass can identify deleted or archived memories.
    for (const [id, rel] of Object.entries(old)) {
      if (!next[id]) removePrevious(id, rel);
    }
    s.db.run("UPDATE vault_sync SET manifest = ?, last_sync = ?, last_error = NULL WHERE project_id = ?", JSON.stringify(next), now(), projectId);
  } catch (e: any) {
    // Keep completed exports on retry without dropping notes we haven't reached.
    s.db.run("UPDATE vault_sync SET manifest = ?, last_error = ? WHERE project_id = ?", JSON.stringify({ ...old, ...next }), String(e?.message ?? e).slice(0, 500), projectId);
    throw e;
  }
  return { written, removed };
}

// ---------------- Canvas ----------------

export interface CanvasCard {
  id: string;
  kind: "memory" | "note" | "artifact";
  /** Memory or artifact id. */
  ref?: string;
  text?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string;
}
export interface CanvasLink {
  id: string;
  from: string;
  to: string;
  label?: string;
  /** Which agent drew it (none = you). */
  by?: string;
}
export interface CanvasData {
  cards: CanvasCard[];
  links: CanvasLink[];
}

const finite = (n: unknown, d: number) => (typeof n === "number" && Number.isFinite(n) ? Math.max(-1e6, Math.min(1e6, n)) : d);

export function cleanCanvas(s: Studio, projectId: string, data: unknown): CanvasData {
  const d = (data && typeof data === "object" ? data : {}) as any;
  const cards: CanvasCard[] = [];
  const ids = new Set<string>();
  for (const c of Array.isArray(d.cards) ? d.cards.slice(0, 500) : []) {
    if (!c || !["memory", "note", "artifact"].includes(c.kind)) throw invalid("A card is a memory, a note or an artifact");
    const id = String(c.id ?? "").slice(0, 60) || newId("card");
    if (ids.has(id)) throw invalid("Two cards have the same id");
    if (c.kind === "memory" && !s.db.get("SELECT 1 FROM memories WHERE id = ? AND project_id = ?", c.ref, projectId)) throw notFound(`Memory ${c.ref}`);
    if (c.kind === "artifact" && !s.db.get("SELECT 1 FROM artifacts WHERE id = ? AND project_id = ?", c.ref, projectId)) throw notFound(`Artifact ${c.ref}`);
    ids.add(id);
    cards.push({
      id,
      kind: c.kind,
      ...(c.kind !== "note" ? { ref: String(c.ref) } : {}),
      ...(c.text != null ? { text: String(c.text).slice(0, 5000) } : {}),
      x: finite(c.x, 0),
      y: finite(c.y, 0),
      w: Math.max(80, Math.min(1200, finite(c.w, 220))),
      h: Math.max(40, Math.min(1200, finite(c.h, 120))),
      ...(c.color ? { color: String(c.color).slice(0, 20) } : {}),
    });
  }
  const links: CanvasLink[] = [];
  for (const l of Array.isArray(d.links) ? d.links.slice(0, 1000) : []) {
    if (!ids.has(l?.from) || !ids.has(l?.to) || l.from === l.to) continue; // drop links to removed cards
    links.push({ id: String(l.id ?? "").slice(0, 60) || newId("lnk"), from: l.from, to: l.to, ...(l.label ? { label: String(l.label).slice(0, 200) } : {}), ...(l.by === "codex" || l.by === "claude" ? { by: l.by } : {}) });
  }
  return { cards, links };
}

const rowToCanvas = (r: any) => ({ id: r.id, title: r.title, data: json<CanvasData>(r.data, { cards: [], links: [] }), created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at });

export function listCanvases(s: Studio, projectId: string) {
  getProject(s, projectId);
  return s.db
    .all<any>("SELECT id, title, data, created_by, created_at, updated_at FROM canvases WHERE project_id = ? ORDER BY updated_at DESC", projectId)
    .map((r) => {
      const c = rowToCanvas(r);
      return { id: c.id, title: c.title, cards: c.data.cards.length, links: c.data.links.length, created_by: c.created_by, updated_at: c.updated_at };
    });
}

export function getCanvas(s: Studio, projectId: string, id: string) {
  const r = s.db.get<any>("SELECT * FROM canvases WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Canvas");
  return rowToCanvas(r);
}

export function createCanvas(s: Studio, projectId: string, input: { title: string; data?: unknown }, a: Actx = USER) {
  getProject(s, projectId);
  const title = String(input.title ?? "").trim().slice(0, 200);
  if (!title) throw invalid("Give the board a name");
  const data = cleanCanvas(s, projectId, input.data ?? {});
  const id = newId("cnv");
  const t = now();
  s.db.run("INSERT INTO canvases (id, project_id, title, data, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)", id, projectId, title, JSON.stringify(data), a.actor, t, t);
  s.log(a, projectId, "canvas.create", { type: "canvas", id }, { title });
  s.emit({ topic: "canvas", project_id: projectId });
  return getCanvas(s, projectId, id);
}

export function saveCanvas(s: Studio, projectId: string, id: string, input: { title?: string; data?: unknown }, a: Actx = USER) {
  const cur = getCanvas(s, projectId, id);
  const title = input.title !== undefined ? String(input.title).trim().slice(0, 200) || cur.title : cur.title;
  const data = input.data !== undefined ? cleanCanvas(s, projectId, input.data) : cur.data;
  s.db.run("UPDATE canvases SET title = ?, data = ?, updated_at = ? WHERE id = ?", title, JSON.stringify(data), now(), id);
  s.emit({ topic: "canvas", project_id: projectId });
  return getCanvas(s, projectId, id);
}

export function deleteCanvas(s: Studio, projectId: string, id: string, a: Actx = USER) {
  getCanvas(s, projectId, id);
  s.db.run("DELETE FROM canvases WHERE id = ?", id);
  s.log(a, projectId, "canvas.delete", { type: "canvas", id });
  s.emit({ topic: "canvas", project_id: projectId });
}

/**
 * An agent adds to a board: a note or a memory card (placed below what's there), optionally linked
 * to an existing card. It can't move or remove anything, so it never undoes your layout.
 */
export function agentAddCard(
  s: Studio,
  projectId: string,
  id: string,
  input: { kind: "memory" | "note"; ref?: string; text?: string; link_to?: string; link_label?: string },
  a: Actx,
) {
  const c = getCanvas(s, projectId, id);
  const bottom = c.data.cards.reduce((y, k) => Math.max(y, k.y + k.h), 0);
  const card: CanvasCard = { id: newId("card"), kind: input.kind, ...(input.ref ? { ref: input.ref } : {}), ...(input.text ? { text: input.text } : {}), x: 0, y: bottom + 40, w: 240, h: 120, color: a.actor };
  if (input.link_to && !c.data.cards.some((k) => k.id === input.link_to)) throw notFound("Card to link to");
  const links = input.link_to ? [...c.data.links, { id: newId("lnk"), from: input.link_to, to: card.id, ...(input.link_label ? { label: input.link_label } : {}) }] : c.data.links;
  const saved = saveCanvas(s, projectId, id, { data: { cards: [...c.data.cards, card], links } }, a);
  s.log(a, projectId, "canvas.add_card", { type: "canvas", id }, { kind: input.kind });
  return { card_id: card.id, canvas: { id: saved.id, title: saved.title, cards: saved.data.cards.length } };
}

// ---------------- Agents building boards ----------------

export interface AgentCardInput { key?: string; kind: "memory" | "note" | "artifact"; memory_id?: string; artifact_id?: string; text?: string; x?: number; y?: number; w?: number; h?: number }
export interface AgentLinkInput { from: string; to: string; label?: string }

/** Cards without a position go in a tidy grid below what's there, 3 per row. */
function placeCards(existing: CanvasCard[], cards: AgentCardInput[], agent: string, keys: Map<string, string>): CanvasCard[] {
  let top = existing.reduce((y, k) => Math.max(y, k.y + k.h), existing.length ? 0 : -40) + 40;
  let col = 0;
  const out: CanvasCard[] = [];
  for (const c of cards) {
    if (!["memory", "note", "artifact"].includes(c.kind)) throw invalid("A card is a memory, a note or an artifact");
    if (c.kind === "memory" && !c.memory_id) throw invalid("A memory card needs memory_id");
    if (c.kind === "artifact" && !c.artifact_id) throw invalid("An image card needs artifact_id");
    if (c.kind === "note" && !c.text?.trim()) throw invalid("A note card needs text");
    const id = newId("card");
    if (c.key) keys.set(c.key, id);
    const placed = typeof c.x === "number" && typeof c.y === "number";
    out.push({
      id,
      kind: c.kind,
      ...(c.kind === "memory" ? { ref: c.memory_id } : c.kind === "artifact" ? { ref: c.artifact_id } : {}),
      ...(c.text ? { text: c.text } : {}),
      x: placed ? c.x! : col * 280,
      y: placed ? c.y! : top,
      w: c.w ?? (c.kind === "artifact" ? 260 : 240),
      h: c.h ?? (c.kind === "artifact" ? 200 : 130),
      color: agent,
    });
    if (!placed && ++col === 3) (col = 0), (top += 170);
  }
  return out;
}

function linkIds(all: CanvasCard[], keys: Map<string, string>, links: AgentLinkInput[], agent: string): CanvasLink[] {
  const ids = new Set(all.map((c) => c.id));
  return links.map((l) => {
    const from = keys.get(l.from) ?? l.from;
    const to = keys.get(l.to) ?? l.to;
    if (!ids.has(from) || !ids.has(to)) throw notFound(`Card ${!ids.has(from) ? l.from : l.to} (use a card id, or the key you gave a new card)`);
    return { id: newId("lnk"), from, to, ...(l.label ? { label: l.label.slice(0, 200) } : {}), by: agent };
  });
}

/** An agent makes a whole board: named, with its cards placed and connected. */
export function agentCreateCanvas(s: Studio, projectId: string, input: { title: string; cards?: AgentCardInput[]; links?: AgentLinkInput[] }, a: Actx) {
  const keys = new Map<string, string>();
  const cards = placeCards([], input.cards ?? [], a.actor, keys);
  const links = linkIds(cards, keys, input.links ?? [], a.actor);
  const c = createCanvas(s, projectId, { title: input.title, data: { cards, links } }, a);
  return { canvas_id: c.id, title: c.title, cards: c.data.cards.map((k) => ({ id: k.id, kind: k.kind, ref: k.ref ?? null })), card_keys: Object.fromEntries(keys), links: c.data.links.length };
}

/**
 * An agent changes a board: adds cards and arrows anywhere, and moves, edits or removes only what
 * it made itself. Your cards and arrows are never moved or removed. It renames only boards it made.
 */
export function agentUpdateCanvas(
  s: Studio,
  projectId: string,
  id: string,
  input: {
    title?: string;
    add_cards?: AgentCardInput[];
    move_cards?: { card_id: string; x: number; y: number; w?: number; h?: number }[];
    edit_cards?: { card_id: string; text: string }[];
    remove_cards?: string[];
    add_links?: AgentLinkInput[];
    remove_links?: string[];
  },
  a: Actx,
) {
  const c = getCanvas(s, projectId, id);
  const mine = (card: CanvasCard | undefined, what: string) => {
    if (!card) throw notFound(`Card ${what}`);
    if (card.color !== a.actor) throw forbidden(`Card ${what} isn't yours: you can only move, edit or remove cards you added.`);
    return card;
  };
  if (input.title !== undefined && c.created_by !== a.actor) throw forbidden("You can only rename boards you made.");
  let cards = [...c.data.cards];
  for (const m of input.move_cards ?? []) {
    mine(cards.find((k) => k.id === m.card_id), m.card_id);
    cards = cards.map((k) => (k.id === m.card_id ? { ...k, x: m.x, y: m.y, ...(m.w ? { w: m.w } : {}), ...(m.h ? { h: m.h } : {}) } : k));
  }
  for (const e of input.edit_cards ?? []) {
    const card = mine(cards.find((k) => k.id === e.card_id), e.card_id);
    if (card.kind !== "note") throw invalid("Only note cards have text to edit");
    // A card about a task keeps the task's name ("Best times" doesn't become just "approved").
    const task = s.db.all<{ title: string }>("SELECT title FROM tasks WHERE project_id = ?", projectId).find((t) => (card.text ?? "").includes(t.title) && !e.text.includes(t.title));
    cards = cards.map((k) => (k.id === e.card_id ? { ...k, text: task ? `${task.title}\n${e.text}` : e.text } : k));
  }
  for (const r of input.remove_cards ?? []) mine(cards.find((k) => k.id === r), r);
  const gone = new Set(input.remove_cards ?? []);
  cards = cards.filter((k) => !gone.has(k.id));
  let links = c.data.links.filter((l) => !gone.has(l.from) && !gone.has(l.to));
  for (const r of input.remove_links ?? []) {
    const l = links.find((x) => x.id === r);
    if (!l) throw notFound(`Arrow ${r}`);
    if (l.by !== a.actor) throw forbidden(`Arrow ${r} isn't yours: you can only remove arrows you drew.`);
  }
  links = links.filter((l) => !(input.remove_links ?? []).includes(l.id));
  const keys = new Map<string, string>();
  const added = placeCards(cards, input.add_cards ?? [], a.actor, keys);
  cards = [...cards, ...added];
  links = [...links, ...linkIds(cards, keys, input.add_links ?? [], a.actor)];
  const saved = saveCanvas(s, projectId, id, { ...(input.title !== undefined ? { title: input.title } : {}), data: { cards, links } }, a);
  s.log(a, projectId, "canvas.agent_update", { type: "canvas", id }, { added: added.length, removed: gone.size });
  return { canvas_id: saved.id, title: saved.title, added_cards: added.map((k) => k.id), card_keys: Object.fromEntries(keys), cards: saved.data.cards.length, links: saved.data.links.length };
}

// ---------------- Background upkeep ----------------

/** Keeps today's journal and the folder copy up to date a few seconds after changes. */
export function startVaultUpkeep(s: Studio, delayMs = 8000) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const onEvent = (ev: { topic: string; project_id: string | null }) => {
    if (!ev.project_id || !["messages", "tasks", "memories", "team"].includes(ev.topic)) return;
    const pid = ev.project_id;
    if (timers.has(pid)) return;
    timers.set(
      pid,
      setTimeout(() => {
        timers.delete(pid);
        try {
          refreshJournal(s, pid);
        } catch (e) {
          console.error("[core] journal:", e);
        }
        try {
          syncVault(s, pid);
        } catch (e) {
          console.error("[core] vault folder copy:", e);
        }
        try {
          syncProjectToLibrary(s, pid);
        } catch (e) {
          console.error("[core] library auto-fill:", e);
        }
      }, delayMs),
    );
  };
  s.events.on("event", onEvent);
  return () => {
    s.events.off("event", onEvent);
    for (const t of timers.values()) clearTimeout(t);
  };
}
