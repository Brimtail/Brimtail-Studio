// Memory housekeeping for the user: likely duplicates and likely conflicts across the whole
// project, merging, bulk review, and a preview of exactly what an agent is given.
// Similarity is plain word overlap, computed locally (no model, nothing leaves the PC).
import type { AgentId, Memory } from "@brimtail/shared-types";
import { VERIFICATION } from "@brimtail/shared-types";
import { forbidden, invalid } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject, updateProject } from "./projects.js";
import { differentFiles, fileRefs, overlap, words } from "../textSim.js";
import { connectMemories, deleteMemory, getMemory, listMemories, setMemoryFlags, updateMemory } from "./memories.js";

/** Categories where two different statements about the same thing can't both be right. */
const RULE_CATEGORIES = new Set(["requirement", "architecture_decision", "coding_convention", "preference", "instruction", "user_instruction"]);

export interface MemoryPair {
  kind: "duplicate" | "conflict";
  a: { id: string; title: string; category: string; verification: string; review_status: string; updated_at: string; content: string };
  b: MemoryPair["a"];
  title_similarity: number;
  content_similarity: number;
  reason: string;
}

const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);

function dismissed(s: Studio, projectId: string): string[] {
  return ((getProject(s, projectId).settings as any)?.memory_dismissed_pairs ?? []) as string[];
}

/** Likely duplicates and conflicts among the project's active memories (newest first). */
export function memoryHealth(s: Studio, projectId: string): { pairs: MemoryPair[]; scanned: number; capped: boolean } {
  const CAP = 1500;
  const mems = listMemories(s, projectId, { limit: CAP, includeRejected: false });
  const skip = new Set(dismissed(s, projectId));
  const prepared = mems.map((m) => ({ m, t: words(m.title), c: words(`${m.title} ${m.content}`), body: words(m.content), files: fileRefs(`${m.title} ${m.content}`) }));
  const brief = (m: Memory) => ({ id: m.id, title: m.title, category: m.category, verification: m.verification, review_status: m.review_status, updated_at: m.updated_at, content: m.content.slice(0, 600) });
  const pairs: MemoryPair[] = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const x = prepared[i], y = prepared[j];
      if (skip.has(pairKey(x.m.id, y.m.id))) continue;
      if (differentFiles(x.files, y.files)) continue; // e.g. the same test note for two different tools
      const ts = overlap(x.t, y.t);
      const cs = overlap(x.c, y.c);
      const bodySim = overlap(x.body, y.body);
      const same = x.m.category === y.m.category;
      const identical = x.m.content.trim() === y.m.content.trim();
      let kind: MemoryPair["kind"] | null = null;
      let reason = "";
      if (identical || (cs >= 0.6 && bodySim >= 0.45) || (same && ts >= 0.75 && bodySim >= 0.45)) {
        kind = "duplicate";
        reason = identical ? "Same content" : cs >= 0.6 ? "Mostly the same words" : "Same category, nearly the same title";
      } else if (same && RULE_CATEGORIES.has(x.m.category) && ts >= 0.5 && bodySim < 0.45) {
        kind = "conflict";
        reason = `Two ${x.m.category.replace(/_/g, " ")}s about the same thing that say different things`;
      } else if ((x.m.verification === "conflicting" || y.m.verification === "conflicting") && ts >= 0.4) {
        kind = "conflict";
        reason = "Marked as conflicting";
      }
      if (kind) pairs.push({ kind, a: brief(x.m), b: brief(y.m), title_similarity: Math.round(ts * 100) / 100, content_similarity: Math.round(cs * 100) / 100, reason });
    }
  }
  pairs.sort((p, q) => (p.kind === q.kind ? q.content_similarity - p.content_similarity : p.kind === "conflict" ? -1 : 1));
  return { pairs: pairs.slice(0, 200), scanned: mems.length, capped: mems.length >= CAP };
}

/** "These two aren't duplicates / don't conflict": stop suggesting the pair. */
export function dismissPair(s: Studio, projectId: string, aId: string, bId: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can dismiss suggestions");
  getMemory(s, projectId, aId);
  getMemory(s, projectId, bId);
  const p = getProject(s, projectId);
  const list = [...new Set([...dismissed(s, projectId), pairKey(aId, bId)])].slice(-2000);
  updateProject(s, projectId, { settings: { ...p.settings, memory_dismissed_pairs: list } }, a);
  s.emit({ topic: "memories", project_id: projectId });
}

/**
 * Merge duplicates into one memory: the kept one gets the others' tags (and, if asked, their text
 * appended), each merged one is archived (not deleted; it can be restored) and linked "merged into".
 */
export function mergeMemories(s: Studio, projectId: string, keepId: string, mergeIds: string[], opts: { appendContent?: boolean } = {}, a: Actx = USER): Memory {
  if (a.actor !== "user") throw forbidden("Only the user can merge memories");
  const ids = [...new Set(mergeIds)].filter((x) => x !== keepId);
  if (!ids.length) throw invalid("Pick at least one other memory to merge");
  if (ids.length > 50) throw invalid("Merge at most 50 at a time");
  const keep = getMemory(s, projectId, keepId);
  const others = ids.map((id) => getMemory(s, projectId, id));
  s.db.tx(() => {
    const tags = [...new Set([...keep.tags, ...others.flatMap((o) => o.tags)])].slice(0, 20);
    const content = opts.appendContent
      ? [keep.content, ...others.filter((o) => o.content.trim() !== keep.content.trim()).map((o) => `--- merged from "${o.title}" ---\n${o.content}`)].join("\n\n").slice(0, 50_000)
      : keep.content;
    updateMemory(s, projectId, keepId, { tags, content }, a);
    for (const o of others) {
      setMemoryFlags(s, projectId, o.id, { archived: true }, a);
      try {
        connectMemories(s, projectId, o.id, keepId, "merged into", a, false);
      } catch {
        /* already linked */
      }
    }
  });
  s.log(a, projectId, "memory.merge", { type: "memory", id: keepId }, { merged: ids });
  s.emit({ topic: "memories", project_id: projectId });
  return getMemory(s, projectId, keepId);
}

/** Both are kept, flagged "conflicting" and linked, so agents see they disagree until you settle it. */
export function markConflict(s: Studio, projectId: string, aId: string, bId: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can mark conflicts");
  s.db.tx(() => {
    updateMemory(s, projectId, aId, { verification: "conflicting" }, a);
    updateMemory(s, projectId, bId, { verification: "conflicting" }, a);
    try {
      connectMemories(s, projectId, aId, bId, "conflicts with", a, false);
    } catch {
      /* already linked */
    }
  });
  s.emit({ topic: "memories", project_id: projectId });
}

export const BULK_ACTIONS = ["approve", "reject", "pending", "archive", "unarchive", "pin", "unpin", "verify", "delete"] as const;

/** One action on many memories at once (the Memory Vault's bulk review). */
export function bulkMemories(
  s: Studio,
  projectId: string,
  input: { ids: string[]; action: (typeof BULK_ACTIONS)[number]; verification?: string },
  a: Actx = USER,
): { changed: number } {
  if (a.actor !== "user") throw forbidden("Only the user can review memories in bulk");
  if (!BULK_ACTIONS.includes(input.action)) throw invalid("Unknown bulk action");
  const ids = [...new Set(input.ids ?? [])];
  if (!ids.length) throw invalid("Select at least one memory");
  if (ids.length > 500) throw invalid("At most 500 at a time");
  if (input.action === "verify" && !(VERIFICATION as readonly string[]).includes(input.verification ?? "")) throw invalid("Pick a verification status");
  for (const id of ids) getMemory(s, projectId, id); // every id must belong to this project
  s.db.tx(() => {
    for (const id of ids) {
      switch (input.action) {
        case "approve":
          updateMemory(s, projectId, id, { review_status: "approved" }, a);
          break;
        case "reject":
          updateMemory(s, projectId, id, { review_status: "rejected" }, a);
          break;
        case "pending":
          updateMemory(s, projectId, id, { review_status: "pending_review" }, a);
          break;
        case "archive":
        case "unarchive":
          setMemoryFlags(s, projectId, id, { archived: input.action === "archive" }, a);
          break;
        case "pin":
        case "unpin":
          setMemoryFlags(s, projectId, id, { pinned: input.action === "pin" }, a);
          break;
        case "verify":
          updateMemory(s, projectId, id, { verification: input.verification as any }, a);
          break;
        case "delete":
          deleteMemory(s, projectId, id, a);
          break;
      }
    }
  });
  s.emit({ topic: "memories", project_id: projectId });
  return { changed: ids.length };
}

/** Exactly what an agent gets from project_get_context, plus what's hidden from it and why. */
export function contextPreview(s: Studio, projectId: string, agent: AgentId, build: (projectId: string) => unknown) {
  const hidden = s.db.all<{ id: string; title: string; reason: string }>(
    `SELECT id, title, CASE WHEN review_status = 'rejected' THEN 'rejected by you' ELSE 'archived' END AS reason
       FROM memories WHERE project_id = ? AND (review_status = 'rejected' OR archived = 1) ORDER BY updated_at DESC LIMIT 200`,
    projectId,
  );
  const context = build(projectId);
  const text = JSON.stringify(context);
  return { agent, context, hidden, size_chars: text.length, approx_tokens: Math.round(text.length / 4) };
}
