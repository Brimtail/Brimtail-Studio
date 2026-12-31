// The shared library: one collection across all projects of memories, lessons and examples you
// approved, with its own graph. A new project can start from what earlier projects learned.
//
// Rules (yours): each project's access is set by you: off (default), read (agents search the
// library and copy items into the project), or read + contribute (agents can offer items, and
// each one waits for your approval). Items are copied, never live links, and keep where they came
// from. Nothing moves between projects any other way.
import type { AgentId, Memory } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { createMemory, getMemory } from "./memories.js";
import { overlap, words } from "../textSim.js";

export type LibraryLevel = "off" | "read" | "contribute";
export type LibraryKind = "memory" | "lesson" | "example";

export interface LibraryItem {
  id: string;
  kind: LibraryKind;
  title: string;
  content: string;
  category: string;
  tags: string[];
  properties: Record<string, string>;
  path: string;
  skill: string | null;
  source_project_id: string | null;
  source_project_name: string;
  source_memory_id: string | null;
  contributed_by: string;
  uses: number;
  created_at: string;
  updated_at: string;
}

const isAgent = (a: Actx) => a.actor === "codex" || a.actor === "claude";
const rowToItem = (r: any): LibraryItem => ({ ...r, tags: json(r.tags, []), properties: json(r.properties, {}) });
const kindOf = (m: Memory): LibraryKind => (m.category === "lesson" ? "lesson" : m.category === "example" ? "example" : "memory");

// ---------------- Access ----------------

export function getAccess(s: Studio, projectId: string): LibraryLevel {
  return (s.db.get<{ level: LibraryLevel }>("SELECT level FROM library_access WHERE project_id = ?", projectId)?.level ?? "off") as LibraryLevel;
}

export function listAccess(s: Studio) {
  return s.db
    .all<any>("SELECT p.id, p.name, COALESCE(a.level, 'off') level FROM projects p LEFT JOIN library_access a ON a.project_id = p.id WHERE p.status = 'active' ORDER BY p.name")
    .map((r) => ({ project_id: r.id, name: r.name, level: r.level as LibraryLevel }));
}

/** Only you set a project's access. */
export function setAccess(s: Studio, projectId: string, level: LibraryLevel, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user sets library access");
  if (!["off", "read", "contribute"].includes(level)) throw invalid("level must be off, read or contribute");
  getProject(s, projectId);
  s.db.run("INSERT INTO library_access (project_id, level) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET level = excluded.level", projectId, level);
  s.log(a, projectId, "library.access", { type: "project", id: projectId }, { level });
  s.emit({ topic: "library", project_id: null });
  return { project_id: projectId, level };
}

function needAccess(s: Studio, projectId: string, want: "read" | "contribute") {
  const level = getAccess(s, projectId);
  if (level === "off") throw forbidden("This project has no access to the shared library. The user can turn it on in Library → Access.");
  if (want === "contribute" && level !== "contribute") throw forbidden("This project can read the shared library but not contribute to it. The user can allow contributions in Library → Access.");
}

// ---------------- Reading ----------------

export function getItem(s: Studio, id: string): LibraryItem {
  const r = s.db.get<any>("SELECT * FROM library_items WHERE id = ?", id);
  if (!r) throw notFound("Library item");
  return rowToItem(r);
}

/** Best matches first: words in the title count most, then the text, the skill and how often it's been used. */
export function searchLibrary(s: Studio, input: { query?: string; kind?: LibraryKind; skill?: string; limit?: number }): (LibraryItem & { score: number })[] {
  const where: string[] = [];
  const params: string[] = [];
  if (input.kind) (where.push("kind = ?"), params.push(input.kind));
  if (input.skill) (where.push("skill = ?"), params.push(input.skill));
  const rows = s.db.all<any>(`SELECT * FROM library_items ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC LIMIT 5000`, ...params).map(rowToItem);
  const q = words(input.query ?? "");
  const scored = rows.map((it) => {
    if (!q.size) return { ...it, score: 1 + Math.log2(1 + it.uses) * 0.1 };
    const t = overlap(q, words(it.title));
    const body = overlap(q, words(`${it.content} ${it.tags.join(" ")} ${it.skill ?? ""}`));
    const hits = [...q].filter((w) => `${it.title} ${it.content}`.toLowerCase().includes(w)).length / q.size;
    return { ...it, score: t * 3 + body * 2 + hits + Math.log2(1 + it.uses) * 0.1 };
  });
  return scored
    .filter((x) => !q.size || x.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, input.limit ?? 50);
}

/** For agents: short results (the full text comes with library_get or when copying). */
export function agentSearch(s: Studio, projectId: string, input: { query: string; kind?: LibraryKind; skill?: string; limit?: number }) {
  needAccess(s, projectId, "read");
  const copied = new Set(s.db.all<{ item_id: string }>("SELECT item_id FROM library_copies WHERE project_id = ?", projectId).map((r) => r.item_id));
  return searchLibrary(s, input).map((it) => ({
    id: it.id,
    kind: it.kind,
    title: it.title,
    skill: it.skill,
    from_project: it.source_project_name,
    excerpt: it.content.slice(0, 240),
    used_by_projects: it.uses,
    already_copied_here: copied.has(it.id),
  }));
}

export function agentGet(s: Studio, projectId: string, id: string) {
  needAccess(s, projectId, "read");
  const it = getItem(s, id);
  const { source_project_id: _p, source_memory_id: _m, ...rest } = it;
  return { ...rest, links: links(s, id) };
}

function links(s: Studio, id: string) {
  return s.db
    .all<any>(
      `SELECT l.relation, l.to_id id, i.title, 'out' dir FROM library_links l JOIN library_items i ON i.id = l.to_id WHERE l.from_id = ?
       UNION ALL SELECT l.relation, l.from_id id, i.title, 'in' dir FROM library_links l JOIN library_items i ON i.id = l.from_id WHERE l.to_id = ?`,
      id,
      id,
    )
    .map((r) => ({ id: r.id, title: r.title, relation: r.relation, direction: r.dir }));
}

export function listItems(s: Studio, opts: { kind?: LibraryKind; skill?: string; query?: string } = {}) {
  return searchLibrary(s, { ...opts, limit: 1000 }).map((it) => ({
    ...it,
    copies: s.db.all<any>("SELECT c.project_id, p.name, c.copied_at FROM library_copies c JOIN projects p ON p.id = c.project_id WHERE c.item_id = ?", it.id),
  }));
}

// ---------------- Copying into a project ----------------

/**
 * A copy of the item becomes a memory of this project, saying where it came from. Lessons and
 * examples keep their skill group, so they're handed over with tasks like the project's own.
 */
export function copyToProject(s: Studio, projectId: string, id: string, a: Actx): { memory_id: string; already: boolean } {
  if (isAgent(a)) needAccess(s, projectId, "read");
  getProject(s, projectId);
  const it = getItem(s, id);
  // It came from this project and the original is still here: nothing to copy.
  if (it.source_project_id === projectId && it.source_memory_id && s.db.get("SELECT 1 FROM memories WHERE id = ? AND project_id = ?", it.source_memory_id, projectId))
    return { memory_id: it.source_memory_id, already: true };
  const prior = s.db.get<any>("SELECT memory_id FROM library_copies WHERE item_id = ? AND project_id = ?", id, projectId);
  if (prior && s.db.get("SELECT 1 FROM memories WHERE id = ? AND project_id = ?", prior.memory_id, projectId)) return { memory_id: prior.memory_id, already: true };
  const { memory } = createMemory(
    s,
    projectId,
    {
      title: it.title,
      content: it.content,
      category: it.category as Memory["category"],
      tags: [...new Set([...it.tags, "from-library"])],
      path: it.path,
      properties: { ...it.properties, library_item: it.id, from_project: it.source_project_name.slice(0, 300) },
      // It worked there; whether it holds here still has to be checked.
      verification: "unverified",
    },
    a,
  );
  const t = now();
  s.db.run(
    "INSERT INTO library_copies (item_id, project_id, memory_id, copied_by, copied_at) VALUES (?,?,?,?,?) ON CONFLICT(item_id, project_id) DO UPDATE SET memory_id = excluded.memory_id, copied_by = excluded.copied_by, copied_at = excluded.copied_at",
    id,
    projectId,
    memory.id,
    a.actor,
    t,
  );
  s.db.run("UPDATE library_items SET uses = (SELECT COUNT(*) FROM library_copies WHERE item_id = ?) WHERE id = ?", id, id);
  s.log(a, projectId, "library.copy", { type: "memory", id: memory.id }, { item: id, title: it.title });
  s.emit({ topic: "library", project_id: null });
  return { memory_id: memory.id, already: false };
}

// ---------------- Adding to the library ----------------

/** Puts a memory into the library (you, directly; or when you approve an agent's offer). */
export function addFromMemory(s: Studio, projectId: string, memoryId: string, a: Actx = USER, contributedBy?: string): LibraryItem {
  if (a.actor !== "user") throw forbidden("Only the user adds to the library (agents offer items with library_contribute)");
  const m = getMemory(s, projectId, memoryId);
  if (m.locked) throw invalid("Locked notes can't go into the library");
  if (m.properties?.library_item) throw conflict("This memory is a copy from the library already");
  return upsertFromMemory(s, projectId, m, contributedBy ?? a.actor, a);
}

const AUTO = "brimtail (auto)";

/** Writes (or refreshes) the library item for a memory, with its links and where it came from. */
function upsertFromMemory(s: Studio, projectId: string, m: Memory, contributedBy: string, a: Actx): LibraryItem {
  const project = getProject(s, projectId);
  const t = now();
  const props: Record<string, string> = { ...(m.properties ?? {}), came_from: `Project "${project.name}"`.slice(0, 300) };
  delete props.chat_record;
  const existing = s.db.get<{ id: string }>("SELECT id FROM library_items WHERE source_memory_id = ?", m.id);
  const id = existing?.id ?? newId("lib");
  if (existing)
    s.db.run(
      "UPDATE library_items SET kind=?, title=?, content=?, category=?, tags=?, properties=?, path=?, skill=?, source_project_name=?, updated_at=?, contributed_by = CASE WHEN contributed_by = ? AND ? <> ? THEN ? ELSE contributed_by END WHERE id=?",
      kindOf(m), m.title, m.content, m.category, JSON.stringify(m.tags), JSON.stringify(props), m.path ?? "", props.skill ?? null, project.name, t, AUTO, contributedBy, AUTO, contributedBy, id,
    );
  else
    s.db.run(
      "INSERT INTO library_items (id, kind, title, content, category, tags, properties, path, skill, source_project_id, source_project_name, source_memory_id, contributed_by, approved_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, kindOf(m), m.title, m.content, m.category, JSON.stringify(m.tags), JSON.stringify(props), m.path ?? "", props.skill ?? null, projectId, project.name, m.id, contributedBy, contributedBy === AUTO ? "auto" : "user", t, t,
    );
  // Its links come along where the other end is in the library too.
  const rels = s.db.all<any>("SELECT from_id, to_id, relation FROM memory_relations WHERE project_id = ? AND (from_id = ? OR to_id = ?)", projectId, m.id, m.id);
  for (const r of rels) {
    const otherMem = r.from_id === m.id ? r.to_id : r.from_id;
    const other = s.db.get<{ id: string }>("SELECT id FROM library_items WHERE source_memory_id = ?", otherMem);
    if (!other) continue;
    const [from, to] = r.from_id === m.id ? [id, other.id] : [other.id, id];
    s.db.run("INSERT OR IGNORE INTO library_links (from_id, to_id, relation) VALUES (?,?,?)", from, to, r.relation);
  }
  if (contributedBy !== AUTO) {
    s.log(a, projectId, "library.add", { type: "memory", id: m.id }, { item: id, title: m.title });
    s.emit({ topic: "library", project_id: null });
  }
  return getItem(s, id);
}

/**
 * Auto-fill (your rule, on by default): every memory of a project is also in the shared library,
 * marked with the project it came from, and kept up to date. Locked, rejected and archived notes
 * and copies that came from the library stay out; when a memory leaves, its auto-added item goes.
 * Reading the library still needs each project's access (Library -> Access).
 */
export function syncProjectToLibrary(s: Studio, projectId: string): { added: number; updated: number; removed: number } {
  let added = 0;
  let updated = 0;
  let removed = 0;
  if (!s.getSettings().library_autofill) return { added, updated, removed };
  const items = new Map(
    s.db.all<any>("SELECT id, source_memory_id, updated_at, contributed_by FROM library_items WHERE source_project_id = ?", projectId).map((r) => [r.source_memory_id, r]),
  );
  const keep = new Set<string>();
  const sys = { actor: "system", sessionId: null } as Actx;
  for (const r of s.db.all<any>(
    "SELECT id, updated_at FROM memories WHERE project_id = ? AND locked = 0 AND archived = 0 AND review_status <> 'rejected' AND json_extract(properties, '$.library_item') IS NULL",
    projectId,
  )) {
    keep.add(r.id);
    const it = items.get(r.id);
    if (it && it.updated_at >= r.updated_at) continue;
    upsertFromMemory(s, projectId, getMemory(s, projectId, r.id), AUTO, sys);
    if (it) updated++;
    else added++;
  }
  for (const [mid, it] of items)
    if (!keep.has(mid) && it.contributed_by === AUTO) {
      s.db.run("DELETE FROM library_items WHERE id = ?", it.id);
      removed++;
    }
  if (added || updated || removed) s.emit({ topic: "library", project_id: null });
  return { added, updated, removed };
}

/** Fills the library from every project (on start, and when you turn auto-fill on). */
export function syncAllToLibrary(s: Studio) {
  const out = { added: 0, updated: 0, removed: 0 };
  for (const p of s.db.all<{ id: string }>("SELECT id FROM projects")) {
    const r = syncProjectToLibrary(s, p.id);
    out.added += r.added;
    out.updated += r.updated;
    out.removed += r.removed;
  }
  return out;
}

/** An agent offers one of this project's memories to the library. You approve or reject it. */
export function contribute(s: Studio, projectId: string, input: { memory_id: string; note?: string }, a: Actx & { actor: AgentId }) {
  needAccess(s, projectId, "contribute");
  const m = getMemory(s, projectId, input.memory_id);
  if (m.locked) throw invalid("Locked notes can't go into the library");
  if (m.properties?.library_item) throw conflict("This memory is a copy from the library already");
  if (m.review_status === "rejected") throw invalid("The user rejected this memory");
  if (s.db.get("SELECT 1 FROM library_proposals WHERE memory_id = ? AND status = 'pending'", m.id)) throw conflict("Already offered; waiting for the user");
  const id = newId("lpr");
  s.db.run("INSERT INTO library_proposals (id, project_id, memory_id, proposed_by, note, created_at) VALUES (?,?,?,?,?,?)", id, projectId, m.id, a.actor, String(input.note ?? "").slice(0, 2000), now());
  s.log(a, projectId, "library.propose", { type: "memory", id: m.id }, { proposal: id });
  s.notify(projectId, "approval_required", `Library: ${a.actor === "codex" ? "Codex" : "Claude"} offers "${m.title}"`, input.note ?? "Approve or reject it in Library → Waiting for you.", "info");
  s.emit({ topic: "library", project_id: null });
  return { proposal_id: id, status: "pending", note: "The user decides; you'll see it in the library once approved." };
}

export function listProposals(s: Studio, status = "pending") {
  return s.db
    .all<any>(
      `SELECT lp.*, p.name project_name, m.title, m.content, m.category FROM library_proposals lp
         JOIN projects p ON p.id = lp.project_id JOIN memories m ON m.id = lp.memory_id
        WHERE lp.status = ? ORDER BY lp.created_at DESC`,
      status,
    )
    .map((r) => ({ ...r, content: r.content.slice(0, 1500) }));
}

export function decideProposal(s: Studio, id: string, approve: boolean, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user approves library contributions");
  const p = s.db.get<any>("SELECT * FROM library_proposals WHERE id = ?", id);
  if (!p) throw notFound("Library offer");
  if (p.status !== "pending") throw conflict(`Already ${p.status}`);
  let itemId: string | null = null;
  if (approve) itemId = addFromMemory(s, p.project_id, p.memory_id, a, p.proposed_by).id;
  s.db.run("UPDATE library_proposals SET status = ?, decided_at = ?, item_id = ? WHERE id = ?", approve ? "approved" : "rejected", now(), itemId, id);
  s.emit({ topic: "library", project_id: null });
  return { status: approve ? "approved" : "rejected", item_id: itemId };
}

export function deleteItem(s: Studio, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user removes library items");
  getItem(s, id);
  s.db.run("DELETE FROM library_items WHERE id = ?", id);
  s.log(a, null, "library.delete", { type: "library", id });
  s.emit({ topic: "library", project_id: null });
}

// ---------------- The library's graph ----------------

/** Items, the skills they belong to and the projects they came from or were copied into. */
export function libraryGraph(s: Studio) {
  const items = s.db.all<any>("SELECT id, kind, title, skill, source_project_id, source_project_name FROM library_items");
  const nodes: { id: string; label: string; type: string }[] = [];
  const edges: { id: string; source: string; target: string; label: string }[] = [];
  const seen = new Set<string>();
  const add = (id: string, label: string, type: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    nodes.push({ id, label, type });
  };
  const edge = (source: string, target: string, label: string) => edges.push({ id: `${source}->${target}:${label}`, source, target, label });
  for (const it of items) {
    add(`item:${it.id}`, it.title, it.kind);
    if (it.skill) {
      add(`skill:${it.skill}`, it.skill, "skill");
      edge(`skill:${it.skill}`, `item:${it.id}`, "skill");
    }
    if (it.source_project_name) {
      const pid = `project:${it.source_project_id ?? it.source_project_name}`;
      add(pid, it.source_project_name, "project");
      edge(pid, `item:${it.id}`, "learned in");
    }
  }
  for (const l of s.db.all<any>("SELECT from_id, to_id, relation FROM library_links")) edge(`item:${l.from_id}`, `item:${l.to_id}`, l.relation);
  for (const c of s.db.all<any>("SELECT c.item_id, c.project_id, p.name FROM library_copies c JOIN projects p ON p.id = c.project_id")) {
    add(`project:${c.project_id}`, c.name, "project");
    edge(`item:${c.item_id}`, `project:${c.project_id}`, "copied to");
  }
  return { nodes, edges };
}
