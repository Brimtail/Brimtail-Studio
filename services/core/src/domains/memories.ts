import { inferSkill } from "./learning.js";
import { MIN_SCORE, semanticAvailable, semanticSearch } from "../embeddings.js";
import { differentFiles, fileRefs, overlap, words } from "../textSim.js";
import { compactDiff, diffLines } from "../textDiff.js";
import type { Memory, MemoryCategory, MemoryRevision, MemoryTemplate, Verification } from "@brimtail/shared-types";
import { MEMORY_CATEGORIES, MEMORY_TEMPLATES, VERIFICATION } from "@brimtail/shared-types";
import { LOCKED_PLACEHOLDER } from "./lockedNotes.js";
import { currentConversation } from "./messages.js";
import { json, newId, now } from "../db.js";
import { forbidden, invalid, notFound } from "../errors.js";
import { findSecret } from "../secrets.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";

export interface MemoryInput {
  title: string;
  content: string;
  category: MemoryCategory;
  tags?: string[];
  verification?: Verification;
  /** Memories to link to: plain ids (linked with `relation`), or {id, relation} for a specific label each. */
  related_ids?: (string | { id: string; relation: string })[];
  /** Label for plain ids in related_ids. Default "related". */
  relation?: string;
  /** Files and images to attach (artifact ids in this project). */
  attachments?: string[];
  /** Your own labelled fields, e.g. { status: "open", skill: "vfx" }. */
  properties?: Record<string, string>;
  /** Place in nested groups, e.g. "Game/Weapons/Sword". */
  path?: string;
  /** A ready-made layout (decision, bug, test_result, lesson, how_to...): fills in what you leave out. */
  template?: MemoryTemplate;
  /** The chat it came from (set automatically for agents). */
  conversation_id?: string | null;
}

/** "Game / Weapons/ Sword " -> "Game/Weapons/Sword". */
export function cleanPath(p: unknown): string {
  const parts = String(p ?? "")
    .split("/")
    .map((x) => x.trim())
    .filter(Boolean);
  if (parts.length > 8) throw invalid("Groups can be nested at most 8 deep");
  if (parts.some((x) => x.length > 60)) throw invalid("A group name can be at most 60 characters");
  return parts.join("/");
}

function cleanProperties(p: unknown): Record<string, string> {
  if (p == null) return {};
  if (typeof p !== "object" || Array.isArray(p)) throw invalid("Properties must be name: value pairs");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    const key = k.trim();
    if (!/^[A-Za-z0-9 _-]{1,40}$/.test(key)) throw invalid(`Property name "${k}" must be 1-40 letters, digits, spaces, - or _`);
    if (String(v ?? "").length > 300) throw invalid(`Property "${key}" is too long (max 300)`);
    out[key] = String(v ?? "");
  }
  if (Object.keys(out).length > 30) throw invalid("At most 30 properties per memory");
  return out;
}

/** Lessons and examples always say their skill: from their group (Skills/vfx) or worked out from the text. */
function withSkill(category: string, path: string, title: string, content: string, props: Record<string, string>): Record<string, string> {
  if (category !== "lesson" && category !== "example") return props;
  if (props.skill?.trim()) return props;
  const fromPath = /^Skills\/([^/]+)/.exec(path)?.[1];
  return { ...props, skill: fromPath ?? inferSkill(`${title} ${content}`) };
}

function checkAttachments(s: Studio, projectId: string, ids: unknown): string[] {
  if (ids == null) return [];
  if (!Array.isArray(ids) || ids.length > 20) throw invalid("Attachments must be a list of at most 20 artifact ids");
  for (const aid of ids) if (typeof aid !== "string" || !s.db.get("SELECT 1 FROM artifacts WHERE id = ? AND project_id = ?", aid, projectId)) throw notFound(`Attachment ${aid}`);
  return [...new Set(ids as string[])];
}

const isAgent = (a: Actx) => a.actor === "codex" || a.actor === "claude";

function rowToMemory(s: Studio, r: any): Memory {
  const related = s.db
    .all<{ id: string }>(
      "SELECT to_id AS id FROM memory_relations WHERE from_id = ? UNION SELECT from_id AS id FROM memory_relations WHERE to_id = ?",
      r.id,
      r.id,
    )
    .map((x) => x.id);
  return {
    id: r.id,
    project_id: r.project_id,
    source_session_id: r.source_session_id,
    source_agent: r.source_agent,
    title: r.title,
    content: r.content,
    category: r.category,
    tags: json(r.tags, []),
    verification: r.verification,
    review_status: r.review_status,
    pinned: !!r.pinned,
    archived: !!r.archived,
    revision: r.revision,
    related_ids: related,
    created_at: r.created_at,
    updated_at: r.updated_at,
    conversation_id: r.conversation_id ?? null,
    attachments: json(r.attachments, []),
    properties: json(r.properties, {}),
    path: r.path ?? "",
    locked: !!r.locked,
    // A locked note's text is encrypted: nobody but the user (with the password) sees it.
    ...(r.locked ? { content: LOCKED_PLACEHOLDER } : {}),
  };
}

function validate(s: Studio, input: Partial<MemoryInput>, partial = false) {
  if (!partial || input.title !== undefined) {
    if (!input.title?.trim()) throw invalid("Memory title is required");
    if (input.title.length > 300) throw invalid("Memory title is too long (max 300)");
  }
  if (!partial || input.content !== undefined) {
    if (!input.content?.trim()) throw invalid("Memory content is required");
    if (input.content.length > 50_000) throw invalid("Memory content is too long (max 50,000 characters)");
  }
  if ((!partial || input.category !== undefined) && !MEMORY_CATEGORIES.includes(input.category as MemoryCategory))
    throw invalid(`Unknown category. Use one of: ${MEMORY_CATEGORIES.join(", ")}`);
  if (input.verification !== undefined && !VERIFICATION.includes(input.verification)) throw invalid("Unknown verification status");
  if (input.tags && (!Array.isArray(input.tags) || input.tags.some((t) => typeof t !== "string" || t.length > 50)))
    throw invalid("Tags must be short strings");
  const secret = findSecret(s, input.title, input.content, ...(input.tags ?? []));
  if (secret) throw invalid(`Rejected: content looks like it contains a ${secret}. Credentials must never be stored in memory.`);
}

/** Always scoped: a memory in another project is reported as "not found". */
export function getMemory(s: Studio, projectId: string, id: string): Memory {
  const r = s.db.get("SELECT * FROM memories WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Memory");
  return rowToMemory(s, r);
}

function snapshotRevision(s: Studio, m: Memory, a: Actx) {
  s.db.run(
    "INSERT INTO memory_revisions (id, memory_id, project_id, revision, title, content, category, tags, verification, changed_by, changed_by_session_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    newId("rev"),
    m.id,
    m.project_id,
    m.revision,
    m.title,
    m.content,
    m.category,
    JSON.stringify(m.tags),
    m.verification,
    a.actor,
    a.sessionId,
    now(),
  );
}

/** An agent saved a fix without saying which bug: Brimtail links it to the open bug it's clearly about. */
function linkToBug(s: Studio, projectId: string, id: string, text: string, a: Actx) {
  const linked = s.db.get("SELECT 1 FROM memory_relations r JOIN memories b ON b.id IN (r.from_id, r.to_id) AND b.id <> ? WHERE (r.from_id = ? OR r.to_id = ?) AND b.category = 'known_bug'", id, id, id);
  if (linked) return;
  const own = words(text);
  const best = s.db
    .all<{ id: string; title: string; content: string }>("SELECT id, title, content FROM memories WHERE project_id = ? AND category = 'known_bug' AND archived = 0 ORDER BY created_at DESC LIMIT 100", projectId)
    .map((b) => ({ id: b.id, sim: overlap(own, words(`${b.title} ${b.content}`)) }))
    .sort((x, y) => y.sim - x.sim)[0];
  if (best && best.sim >= 0.3) connectMemories(s, projectId, id, best.id, "fixes", a, false);
}

export function createMemory(
  s: Studio,
  projectId: string,
  input: MemoryInput,
  a: Actx = USER,
): { memory: Memory; similar: SimilarMemory[] } {
  getProject(s, projectId);
  // A template fills in the category, the layout and default properties you didn't give.
  if (input.template) {
    const tpl = MEMORY_TEMPLATES[input.template];
    if (!tpl) throw invalid(`Unknown template. Use one of: ${Object.keys(MEMORY_TEMPLATES).join(", ")}`);
    input = {
      ...input,
      category: input.category ?? (tpl.category as MemoryCategory),
      content: input.content?.trim() ? input.content : tpl.content,
      properties: { ...tpl.properties, ...(input.properties ?? {}) },
    };
  }
  validate(s, input);
  const path = cleanPath(input.path);
  const properties = withSkill(input.category, path, input.title ?? "", input.content ?? "", cleanProperties(input.properties));
  const attachments = checkAttachments(s, projectId, input.attachments);
  // Agents' memories remember the chat the user was working in; yours, the chat you name (if any).
  const conversationId = isAgent(a) ? currentConversation(s, projectId)?.id ?? null : input.conversation_id ?? null;
  if (conversationId && !s.db.get("SELECT 1 FROM conversations WHERE id = ? AND project_id = ?", conversationId, projectId)) throw notFound("Conversation");
  const id = newId("mem");
  const t = now();
  const review = isAgent(a) && s.getSettings().require_memory_review ? "pending_review" : "approved";
  const verification: Verification = input.verification ?? (isAgent(a) ? "unverified" : "confirmed");
  const memory = s.db.tx(() => {
    s.db.run(
      "INSERT INTO memories (id, project_id, source_session_id, source_agent, title, content, category, tags, verification, review_status, created_at, updated_at, conversation_id, attachments, properties, path) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id,
      projectId,
      a.sessionId,
      a.actor,
      input.title.trim(),
      input.content,
      input.category,
      JSON.stringify(input.tags ?? []),
      verification,
      review,
      t,
      t,
      conversationId,
      JSON.stringify(attachments),
      JSON.stringify(properties),
      path,
    );
    for (const r of input.related_ids ?? []) {
      const [rid, rel] = typeof r === "string" ? [r, input.relation ?? "related"] : [r.id, r.relation];
      connectMemories(s, projectId, id, rid, rel, a, false);
    }
    syncTextLinks(s, projectId, id, input.content);
    if (isAgent(a) && input.category === "bug_fix") linkToBug(s, projectId, id, `${input.title} ${input.content}`, a);
    const m = getMemory(s, projectId, id);
    snapshotRevision(s, m, a);
    return m;
  });
  s.log(a, projectId, "memory.create", { type: "memory", id }, { title: memory.title, category: memory.category });
  s.emit({ topic: "memories", project_id: projectId });
  return { memory, similar: findSimilar(s, projectId, memory) };
}

export function updateMemory(
  s: Studio,
  projectId: string,
  id: string,
  patch: Partial<MemoryInput> & { review_status?: Memory["review_status"] },
  a: Actx = USER,
): Memory {
  const cur = getMemory(s, projectId, id);
  validate(s, patch, true);
  if (patch.review_status && isAgent(a)) throw forbidden("Only the user can approve or reject memories");
  if (cur.locked && patch.content !== undefined) throw invalid("This note is locked: unlock it to change its text");
  const extra = {
    path: patch.path !== undefined ? cleanPath(patch.path) : cur.path ?? "",
    properties: withSkill(
      patch.category ?? cur.category,
      patch.path !== undefined ? cleanPath(patch.path) : cur.path ?? "",
      patch.title ?? cur.title,
      patch.content ?? cur.content,
      patch.properties !== undefined ? cleanProperties(patch.properties) : cur.properties ?? {},
    ),
    attachments: patch.attachments !== undefined ? checkAttachments(s, projectId, patch.attachments) : cur.attachments ?? [],
  };
  const next = {
    title: patch.title?.trim() ?? cur.title,
    content: patch.content ?? cur.content,
    category: patch.category ?? cur.category,
    tags: patch.tags ?? cur.tags,
    verification: patch.verification ?? cur.verification,
    review_status: patch.review_status ?? (isAgent(a) && s.getSettings().require_memory_review ? "pending_review" : cur.review_status),
  };
  const m = s.db.tx(() => {
    s.db.run(
      "UPDATE memories SET title=?, content=CASE WHEN locked = 1 THEN content ELSE ? END, category=?, tags=?, verification=?, review_status=?, path=?, properties=?, attachments=?, revision=revision+1, updated_at=? WHERE id=? AND project_id=?",
      next.title,
      next.content,
      next.category,
      JSON.stringify(next.tags),
      next.verification,
      next.review_status,
      extra.path,
      JSON.stringify(extra.properties),
      JSON.stringify(extra.attachments),
      now(),
      id,
      projectId,
    );
    if (!cur.locked && patch.content !== undefined) syncTextLinks(s, projectId, id, next.content);
    const m = getMemory(s, projectId, id);
    snapshotRevision(s, m, a);
    return m;
  });
  s.log(a, projectId, "memory.update", { type: "memory", id }, { revision: m.revision, fields: Object.keys(patch) });
  s.emit({ topic: "memories", project_id: projectId });
  return m;
}

export function setMemoryFlags(
  s: Studio,
  projectId: string,
  id: string,
  flags: { pinned?: boolean; archived?: boolean },
  a: Actx = USER,
): Memory {
  getMemory(s, projectId, id);
  if (flags.pinned !== undefined) s.db.run("UPDATE memories SET pinned=? WHERE id=? AND project_id=?", flags.pinned ? 1 : 0, id, projectId);
  if (flags.archived !== undefined)
    s.db.run("UPDATE memories SET archived=?, updated_at=? WHERE id=? AND project_id=?", flags.archived ? 1 : 0, now(), id, projectId);
  s.log(a, projectId, flags.archived !== undefined ? "memory.archive" : "memory.pin", { type: "memory", id }, flags);
  s.emit({ topic: "memories", project_id: projectId });
  return getMemory(s, projectId, id);
}

/** Permanent delete is a user-only action (agents can only archive). */
export function deleteMemory(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (isAgent(a)) throw forbidden("Agents cannot permanently delete memories; archive instead");
  const m = getMemory(s, projectId, id);
  s.db.run("DELETE FROM memories WHERE id = ? AND project_id = ?", id, projectId);
  s.log(a, projectId, "memory.delete", { type: "memory", id }, { title: m.title });
  s.emit({ topic: "memories", project_id: projectId });
}

export function listMemories(
  s: Studio,
  projectId: string,
  f: { category?: string; includeArchived?: boolean; includeRejected?: boolean; review_status?: string; agent?: string; pinnedOnly?: boolean; limit?: number; path?: string; conversation_id?: string } = {},
): Memory[] {
  const where = ["project_id = ?"];
  const params: (string | number)[] = [projectId];
  // A group and everything nested inside it.
  if (f.path) {
    const p = cleanPath(f.path);
    where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
    params.push(p, p.replace(/[\\%_]/g, (c) => "\\" + c) + "/%");
  }
  if (f.conversation_id) {
    where.push("conversation_id = ?");
    params.push(f.conversation_id);
  }
  if (!f.includeArchived) where.push("archived = 0");
  // Memories the user rejected are hidden from agents (and from context packages); the vault still shows them.
  if (!f.includeRejected && f.review_status !== "rejected") where.push("review_status <> 'rejected'");
  if (f.category) {
    where.push("category = ?");
    params.push(f.category);
  }
  if (f.review_status) {
    where.push("review_status = ?");
    params.push(f.review_status);
  }
  if (f.agent) {
    where.push("source_agent = ?");
    params.push(f.agent);
  }
  if (f.pinnedOnly) where.push("pinned = 1");
  return s.db
    .all(`SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY pinned DESC, updated_at DESC LIMIT ?`, ...params, f.limit ?? 500)
    .map((r) => rowToMemory(s, r));
}

/** Turns free text into a safe FTS5 query: every word quoted, prefix-matched. */
export function ftsQuery(text: string, mode: "and" | "or" = "and"): string | null {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((w) => w.length > 1)
    .slice(0, 12);
  if (!words.length) return null;
  return words.map((w) => `"${w}"*`).join(mode === "and" ? " " : " OR ");
}

/**
 * "Quoted" searches and symbol words (test_pk, v1.2, a@b) look for that exact text. A sentence that
 * merely has a hyphenated or symbol word in it (two or more ordinary words) searches normally.
 */
function isExactSearch(text: string): boolean {
  if (/^".+"$/.test(text)) return true;
  if (!/[^\p{L}\p{N}\s]/u.test(text)) return false;
  return text.split(/\s+/).filter((w) => /^\p{L}+(['’-]\p{L}+)*[?!.,;:]*$/u.test(w) && !/-[?!.,;:]*$/.test(w)).length < 2;
}

export function searchMemories(
  s: Studio,
  projectId: string,
  query: string,
  opts: { includeArchived?: boolean; includeRejected?: boolean; limit?: number; category?: string } = {},
): (Memory & { snippet: string })[] {
  const rej = opts.includeRejected ? "" : "AND review_status <> 'rejected'";
  // Exact mode: a search in "quotes", or one containing symbols (FAKE-, test_pk, v1.2, a@b),
  // matches that exact text, capitals included, instead of loose word matching.
  const trimmed = query.trim();
  const quoted = /^".+"$/.test(trimmed);
  if (isExactSearch(trimmed)) {
    const needle = quoted ? trimmed.slice(1, -1) : trimmed;
    if (!needle) return [];
    const rows = s.db.all<any>(
      `SELECT * FROM memories WHERE project_id = ? ${opts.includeArchived ? "" : "AND archived = 0"} ${rej} ${opts.category ? "AND category = ?" : ""}
         AND (instr(title, ?) > 0 OR instr(content, ?) > 0 OR instr(tags, ?) > 0)
       ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
      projectId,
      ...(opts.category ? [opts.category] : []),
      needle,
      needle,
      needle,
      opts.limit ?? 50,
    );
    return rows.map((r) => {
      const text: string = r.content.includes(needle) ? r.content : r.title;
      const i = text.indexOf(needle);
      const snippet = i < 0 ? text.slice(0, 80) : `${i > 40 ? "…" : ""}${text.slice(Math.max(0, i - 40), i)}[${needle}]${text.slice(i + needle.length, i + needle.length + 40)}…`;
      return { ...rowToMemory(s, r), snippet: r.locked ? LOCKED_PLACEHOLDER : snippet };
    });
  }
  const q = ftsQuery(query);
  if (!q) return [];
  const rows = s.db.all<any>(
    `SELECT m.*, snippet(memories_fts, 1, '[', ']', '…', 12) AS snippet
       FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ? AND m.project_id = ? ${opts.includeArchived ? "" : "AND m.archived = 0"} ${rej.replace("review_status", "m.review_status")}
        ${opts.category ? "AND m.category = ?" : ""}
      ORDER BY bm25(memories_fts, 5.0, 1.0, 2.0) LIMIT ?`,
    q,
    projectId,
    ...(opts.category ? [opts.category] : []),
    opts.limit ?? 50,
  );
  return rows.map((r) => ({ ...rowToMemory(s, r), snippet: r.locked ? LOCKED_PLACEHOLDER : r.snippet }));
}

export type SmartHit = Memory & { snippet: string; match: "words" | "meaning" | "both" };

/**
 * Search by words and by meaning together. With the local model there, memories that mean the same
 * thing are found even without shared words, and the two lists are merged (a memory both find comes
 * first). Exact searches ("quoted" or with symbols) stay exact. Without the model: words only, as before.
 */
export function searchMemoriesSmart(
  s: Studio,
  projectId: string,
  query: string,
  opts: { includeArchived?: boolean; includeRejected?: boolean; limit?: number; category?: string } = {},
): SmartHit[] | Promise<SmartHit[]> {
  const limit = opts.limit ?? 50;
  const trimmed = query.trim();
  // Ordinary sentence punctuation (what's the port? yes, no; done.) isn't a symbol to match exactly.
  const natural = trimmed
    .replace(/[?!,;]+/g, " ")
    .replace(/\.(?=\s|$)/g, " ")
    .replace(/['’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const exact = /^".+"$/.test(trimmed) || isExactSearch(natural);
  const words = searchMemories(s, projectId, exact ? query : natural, { ...opts, limit: Math.max(limit, 50) });
  if (exact || !trimmed || !semanticAvailable(s)) return words.slice(0, limit).map((m) => ({ ...m, match: "words" as const }));
  return semanticSearch(s, projectId, natural, 100)
    .then((sem) => {
      // Reciprocal rank fusion: rank in each list counts; strong meaning matches stand on their own.
      const score = new Map<string, number>();
      words.forEach((m, i) => score.set(m.id, (score.get(m.id) ?? 0) + 1 / (60 + i)));
      const meaning = new Map<string, number>();
      sem.forEach((h, i) => {
        if (h.score < MIN_SCORE) return;
        meaning.set(h.id, h.score);
        score.set(h.id, (score.get(h.id) ?? 0) + 1 / (60 + i));
      });
      const byWord = new Map(words.map((m) => [m.id, m]));
      const out: SmartHit[] = [];
      for (const [id] of [...score].sort((a, b) => b[1] - a[1])) {
        const w = byWord.get(id);
        let m: (Memory & { snippet: string }) | null = w ?? null;
        if (!m) {
          const r = s.db.get<any>(
            `SELECT * FROM memories WHERE id = ? AND project_id = ? ${opts.includeArchived ? "" : "AND archived = 0"} ${opts.includeRejected ? "" : "AND review_status <> 'rejected'"} ${opts.category ? "AND category = ?" : ""}`,
            id,
            projectId,
            ...(opts.category ? [opts.category] : []),
          );
          if (!r) continue;
          const mm = rowToMemory(s, r);
          m = { ...mm, snippet: mm.content.slice(0, 160) };
        }
        out.push({ ...m, match: w && meaning.has(id) ? "both" : w ? "words" : "meaning" });
        if (out.length >= limit) break;
      }
      return out;
    })
    .catch(() => words.slice(0, limit).map((m) => ({ ...m, match: "words" as const }))); // model trouble: words still work
}

export interface SimilarMemory {
  id: string;
  title: string;
  category: string;
  verification: string;
  kind: "possible_duplicate" | "possible_conflict";
}

/**
 * Same-project only, for warning about a memory that's being added. Candidates come from a word
 * search on its title and content; they're kept when the words mostly match. A confirmed memory in
 * the same category that says something different is a possible conflict.
 */
export function findSimilar(s: Studio, projectId: string, m: Memory): SimilarMemory[] {
  const own = words(`${m.title} ${m.content}`);
  const ownTitle = words(m.title);
  const q = ftsQuery([...ownTitle, ...[...own].slice(0, 8)].join(" "), "or");
  if (!q) return [];
  const rows = s.db.all<any>(
    `SELECT m.id, m.title, m.category, m.verification, m.content, bm25(memories_fts) AS score
       FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ? AND m.project_id = ? AND m.id <> ? AND m.archived = 0 AND m.review_status <> 'rejected'
      ORDER BY score LIMIT 25`,
    q,
    projectId,
    m.id,
  );
  const out: SimilarMemory[] = [];
  const ownFiles = fileRefs(`${m.title} ${m.content}`);
  for (const r of rows) {
    if (differentFiles(ownFiles, fileRefs(`${r.title} ${r.content}`))) continue;
    const ts = overlap(ownTitle, words(r.title));
    const cs = overlap(own, words(`${r.title} ${r.content}`));
    const sameCat = r.category === m.category;
    if (cs >= 0.55 || (sameCat && ts >= 0.6)) {
      const cc = overlap(words(m.content), words(r.content)); // the statements themselves, without the titles
      const conflict = sameCat && r.verification === "confirmed" && cc < 0.45 && r.content.trim() !== m.content.trim();
      out.push({ id: r.id, title: r.title, category: r.category, verification: r.verification, kind: conflict ? "possible_conflict" : "possible_duplicate" });
    }
    if (out.length >= 5) break;
  }
  return out;
}

/** What's already saved that says the same as this new one (checked before an agent saves it). */
export function duplicatesOf(s: Studio, projectId: string, input: MemoryInput): SimilarMemory[] {
  const category = input.category ?? (input.template ? (MEMORY_TEMPLATES[input.template]?.category as MemoryCategory) : "general");
  if (!input.title?.trim() || !input.content?.trim()) return [];
  return findSimilar(s, projectId, { id: "", title: input.title, content: input.content, category } as Memory).filter((m) => m.kind === "possible_duplicate" && m.category === category);
}

export function connectMemories(
  s: Studio,
  projectId: string,
  fromId: string,
  toId: string,
  relation = "related",
  a: Actx = USER,
  emit = true,
) {
  if (fromId === toId) throw invalid("A memory cannot be connected to itself");
  getMemory(s, projectId, fromId);
  getMemory(s, projectId, toId);
  if (!/^[a-z_ ]{2,40}$/i.test(relation)) throw invalid("Relation label must be 2-40 letters");
  s.db.run(
    "INSERT OR IGNORE INTO memory_relations (id, project_id, from_id, to_id, relation, created_at) VALUES (?,?,?,?,?,?)",
    newId("rel"),
    projectId,
    fromId,
    toId,
    relation,
    now(),
  );
  if (emit) {
    s.log(a, projectId, "memory.connect", { type: "memory", id: fromId }, { to: toId, relation });
    s.emit({ topic: "memories", project_id: projectId });
  }
}

export function disconnectMemories(s: Studio, projectId: string, fromId: string, toId: string, a: Actx = USER) {
  s.db.run(
    "DELETE FROM memory_relations WHERE project_id = ? AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))",
    projectId,
    fromId,
    toId,
    toId,
    fromId,
  );
  s.log(a, projectId, "memory.disconnect", { type: "memory", id: fromId }, { to: toId });
  s.emit({ topic: "memories", project_id: projectId });
}

export function getRelated(s: Studio, projectId: string, id: string): (Memory & { relation: string })[] {
  getMemory(s, projectId, id);
  const rows = s.db.all<any>(
    `SELECT m.*, r.relation FROM memory_relations r JOIN memories m ON m.id = r.to_id WHERE r.from_id = ? AND r.project_id = ?
     UNION
     SELECT m.*, r.relation FROM memory_relations r JOIN memories m ON m.id = r.from_id WHERE r.to_id = ? AND r.project_id = ?`,
    id,
    projectId,
    id,
    projectId,
  );
  return rows.map((r) => ({ ...rowToMemory(s, r), relation: r.relation }));
}

export function listRevisions(s: Studio, projectId: string, id: string): MemoryRevision[] {
  getMemory(s, projectId, id);
  return s.db
    .all<any>("SELECT * FROM memory_revisions WHERE memory_id = ? AND project_id = ? ORDER BY revision DESC", id, projectId)
    .map((r) => ({ ...r, tags: json(r.tags, []) }));
}

export function restoreRevision(s: Studio, projectId: string, id: string, revision: number, a: Actx = USER): Memory {
  const rev = s.db.get<any>("SELECT * FROM memory_revisions WHERE memory_id = ? AND project_id = ? AND revision = ?", id, projectId, revision);
  if (!rev) throw notFound("Revision");
  return updateMemory(
    s,
    projectId,
    id,
    { title: rev.title, content: rev.content, category: rev.category, tags: json(rev.tags, []), verification: rev.verification },
    a,
  );
}

// ---------- Export / import (user-initiated only) ----------

export function exportMemories(s: Studio, projectId: string, format: "json" | "markdown"): string {
  const p = getProject(s, projectId);
  const mems = listMemories(s, projectId, { includeArchived: true, limit: 100000 });
  if (format === "json") {
    return JSON.stringify(
      { format: "brimtail-studio-memory", version: 1, project: { id: p.id, name: p.name }, exported_at: now(), memories: mems },
      null,
      2,
    );
  }
  const lines = [`# ${p.name} — memory export`, "", `Exported ${now()}`, ""];
  for (const m of mems) {
    lines.push(`## ${m.title}`, "");
    lines.push(
      `- Category: ${m.category}`,
      `- Verification: ${m.verification}`,
      `- Source: ${m.source_agent}${m.source_session_id ? ` (session ${m.source_session_id})` : ""}`,
      `- Tags: ${m.tags.join(", ") || "none"}`,
      `- Updated: ${m.updated_at}${m.archived ? " (archived)" : ""}`,
      "",
      m.content,
      "",
    );
  }
  return lines.join("\n");
}

/** Imports a file the user explicitly selected. Imported items start as pending review. */
export function importMemories(s: Studio, projectId: string, fileText: string, a: Actx = USER): { imported: number; skipped: string[] } {
  let data: any;
  try {
    data = JSON.parse(fileText);
  } catch {
    throw invalid("Import file is not valid JSON");
  }
  if (data?.format !== "brimtail-studio-memory" || !Array.isArray(data.memories)) throw invalid("Not a Brimtail Studio memory export");
  const skipped: string[] = [];
  let imported = 0;
  s.db.tx(() => {
    for (const m of data.memories) {
      try {
        const { memory } = createMemory(
          s,
          projectId,
          {
            title: String(m.title ?? ""),
            content: String(m.content ?? ""),
            category: m.category,
            tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
            verification: VERIFICATION.includes(m.verification) ? m.verification : "unverified",
          },
          a,
        );
        s.db.run("UPDATE memories SET review_status = 'pending_review' WHERE id = ?", memory.id);
        imported++;
      } catch (e: any) {
        skipped.push(`${m?.title ?? "(untitled)"}: ${e.message}`);
      }
    }
  });
  s.log(a, projectId, "memory.import", null, { imported, skipped: skipped.length });
  s.emit({ topic: "memories", project_id: projectId });
  return { imported, skipped };
}

/** Cross-project sharing: user-only, explicit, creates a copy with provenance. */
export function copyMemoryToProject(s: Studio, fromProjectId: string, id: string, toProjectId: string, a: Actx = USER): Memory {
  if (a.actor !== "user") throw forbidden("Only the user can share memory between projects");
  const m = getMemory(s, fromProjectId, id);
  const { memory } = createMemory(
    s,
    toProjectId,
    { title: m.title, content: m.content, category: m.category, tags: [...m.tags, "shared-copy"], verification: m.verification },
    a,
  );
  s.log(a, toProjectId, "memory.cross_project_copy", { type: "memory", id: memory.id }, { from_project: fromProjectId, from_memory: id });
  return memory;
}

// ---------- [[Links]] inside the text, backlinks, unlinked mentions, revision diffs ----------

/** The label used for links written in the text as [[Title]]; kept in step with the text. */
export const TEXT_LINK = "links to";
const WIKI = /\[\[([^\[\]|]{1,300})(?:\|[^\[\]]{0,300})?\]\]/g;

/** The targets written as [[Title]] or [[mem_id]] (or [[target|shown text]]) in a text. */
export function parseWikiLinks(content: string): string[] {
  return [...new Set([...content.matchAll(WIKI)].map((m) => m[1].trim()).filter(Boolean))];
}

/** Finds a memory in this project by id or exact title (any capitals). Rejected memories don't count. */
function resolveTarget(s: Studio, projectId: string, target: string): string | null {
  const r = /^mem_[a-z0-9]+$/i.test(target)
    ? s.db.get<{ id: string }>("SELECT id FROM memories WHERE id = ? AND project_id = ?", target, projectId)
    : s.db.get<{ id: string }>(
        "SELECT id FROM memories WHERE project_id = ? AND lower(title) = lower(?) AND review_status <> 'rejected' ORDER BY archived, updated_at DESC LIMIT 1",
        projectId,
        target,
      );
  return r?.id ?? null;
}

/**
 * Makes the "links to" connections match the [[links]] in a memory's text: new ones are added,
 * ones removed from the text are dropped. Connections made by hand (other labels) are left alone.
 * Returns the [[targets]] that don't match any memory yet.
 */
export function syncTextLinks(s: Studio, projectId: string, memoryId: string, content: string): string[] {
  const unresolved: string[] = [];
  const want = new Set<string>();
  for (const t of parseWikiLinks(content)) {
    const id = resolveTarget(s, projectId, t);
    if (!id) unresolved.push(t);
    else if (id !== memoryId) want.add(id);
  }
  const have = s.db.all<{ to_id: string }>("SELECT to_id FROM memory_relations WHERE project_id = ? AND from_id = ? AND relation = ?", projectId, memoryId, TEXT_LINK).map((r) => r.to_id);
  for (const id of have) if (!want.has(id)) s.db.run("DELETE FROM memory_relations WHERE project_id = ? AND from_id = ? AND to_id = ? AND relation = ?", projectId, memoryId, id, TEXT_LINK);
  for (const id of want)
    if (!have.includes(id))
      s.db.run("INSERT OR IGNORE INTO memory_relations (id, project_id, from_id, to_id, relation, created_at) VALUES (?,?,?,?,?,?)", newId("rel"), projectId, memoryId, id, TEXT_LINK, now());
  return unresolved;
}

/** What links here: every memory with a connection pointing at this one (text links and by hand). */
export function backlinks(s: Studio, projectId: string, id: string): (Memory & { relation: string })[] {
  getMemory(s, projectId, id);
  return s.db
    .all<any>(
      "SELECT m.*, r.relation FROM memory_relations r JOIN memories m ON m.id = r.from_id WHERE r.to_id = ? AND r.project_id = ? AND m.review_status <> 'rejected' ORDER BY m.updated_at DESC",
      id,
      projectId,
    )
    .map((r) => ({ ...rowToMemory(s, r), relation: r.relation }));
}

const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Memories that mention this one's title in their text but aren't connected to it. */
export function unlinkedMentions(s: Studio, projectId: string, id: string): { id: string; title: string; excerpt: string }[] {
  const m = getMemory(s, projectId, id);
  const title = m.title.trim();
  if (title.length < 3) return [];
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(title)}($|[^\\p{L}\\p{N}])`, "iu");
  const rows = s.db.all<any>(
    `SELECT id, title, content FROM memories WHERE project_id = ? AND id <> ? AND locked = 0 AND archived = 0 AND review_status <> 'rejected'
       AND instr(lower(content), lower(?)) > 0
       AND NOT EXISTS (SELECT 1 FROM memory_relations r WHERE r.project_id = memories.project_id AND ((r.from_id = memories.id AND r.to_id = ?) OR (r.to_id = memories.id AND r.from_id = ?)))
     LIMIT 50`,
    projectId,
    id,
    title,
    id,
    id,
  );
  const out: { id: string; title: string; excerpt: string }[] = [];
  for (const r of rows) {
    // Already written as a [[link]] that didn't resolve? Still a mention; otherwise it must be a whole word.
    const hit = re.exec(r.content);
    if (!hit) continue;
    const at = hit.index + hit[1].length;
    out.push({ id: r.id, title: r.title, excerpt: `${at > 50 ? "…" : ""}${r.content.slice(Math.max(0, at - 50), at + title.length + 50)}…` });
  }
  return out;
}

/** Turns the first plain mention of `toId`'s title in `fromId`'s text into a [[link]] (a new revision). */
export function linkMention(s: Studio, projectId: string, fromId: string, toId: string, a: Actx = USER): Memory {
  const target = getMemory(s, projectId, toId);
  const from = getMemory(s, projectId, fromId);
  if (from.locked) throw invalid("That note is locked");
  const re = new RegExp(`(^|[^\\p{L}\\p{N}\\[])(${escapeRe(target.title.trim())})($|[^\\p{L}\\p{N}\\]])`, "iu");
  if (!re.test(from.content)) throw invalid(`"${from.title}" doesn't mention "${target.title}" any more`);
  const content = from.content.replace(re, (_x, pre, word, post) => `${pre}[[${word}]]${post}`);
  return updateMemory(s, projectId, fromId, { content }, a);
}

/** Line-by-line differences between two revisions of a memory (older first). */
export function diffRevisions(s: Studio, projectId: string, id: string, fromRev: number, toRev: number) {
  getMemory(s, projectId, id);
  const get = (rev: number) => s.db.get<any>("SELECT title, content FROM memory_revisions WHERE memory_id = ? AND project_id = ? AND revision = ?", id, projectId, rev);
  const a = get(fromRev);
  const b = get(toRev);
  if (!a || !b) throw notFound("Revision");
  const d = diffLines(a.content, b.content);
  return { from: fromRev, to: toRev, title_changed: a.title !== b.title ? { from: a.title, to: b.title } : null, added: d.added, removed: d.removed, lines: compactDiff(d, 3) };
}

/** Titles starting with (or containing) some text: for [[ autocomplete. */
export function suggestTitles(s: Studio, projectId: string, text: string, limit = 8): { id: string; title: string }[] {
  const q = text.trim().toLowerCase();
  return s.db.all<{ id: string; title: string }>(
    `SELECT id, title FROM memories WHERE project_id = ? AND review_status <> 'rejected' AND archived = 0 AND instr(lower(title), ?) > 0
     ORDER BY CASE WHEN lower(title) LIKE ? THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`,
    projectId,
    q,
    q.replace(/[%_]/g, "") + "%",
    limit,
  );
}
