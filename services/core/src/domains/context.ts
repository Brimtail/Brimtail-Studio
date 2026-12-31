// Lean context: an agent that already loaded the project context in its conversation asks only for
// what changed since (project_get_updates), instead of reloading everything on every wake.
import { now } from "../db.js";
import type { Studio } from "../studio.js";
import type { AgentContext } from "./projects.js";

/** Remembers when this session last loaded the context. */
export function markContextRead(s: Studio, sessionId: string, at = now()) {
  s.db.run("UPDATE sessions SET context_read_at = ? WHERE id = ?", at, sessionId);
}

const clip = (t: string, n = 140) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/**
 * Everything that changed in the project since this session last loaded context: task changes,
 * new or edited memories (titles only), decisions, plans, handoffs, artifacts, and new messages.
 */
export function projectUpdates(s: Studio, ctx: AgentContext) {
  const since = s.db.get<{ t: string | null }>("SELECT context_read_at AS t FROM sessions WHERE id = ?", ctx.sessionId)?.t ?? null;
  const at = now();
  if (!since) {
    return { since: null, note: "You haven't loaded this project's context in this session yet: call project_get_context once, then use project_get_updates afterwards." };
  }
  const pid = ctx.projectId;
  const tasks = s.db
    .all<any>("SELECT id, title, status, assigned_agent, progress_pct, updated_at FROM tasks WHERE project_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT 40", pid, since)
    .map((t) => ({ id: t.id, title: clip(t.title), status: t.status, assigned_agent: t.assigned_agent, progress_pct: t.progress_pct }));
  const memories = s.db
    .all<any>(
      "SELECT id, title, category, verification, created_at, updated_at FROM memories WHERE project_id = ? AND updated_at > ? AND archived = 0 AND review_status <> 'rejected' ORDER BY updated_at DESC LIMIT 40",
      pid,
      since,
    )
    .map((m) => ({ id: m.id, title: clip(m.title), category: m.category, verification: m.verification, new: m.created_at > since }));
  const removed = s.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE project_id = ? AND updated_at > ? AND (archived = 1 OR review_status = 'rejected')", pid, since)?.n ?? 0;
  const decisions = s.db
    .all<any>("SELECT id, title, status, answer FROM decisions WHERE project_id = ? AND (created_at > ? OR answered_at > ?) ORDER BY created_at DESC LIMIT 20", pid, since, since)
    .map((d) => ({ id: d.id, title: clip(d.title), status: d.status, answer: d.answer ? clip(d.answer, 200) : null }));
  const plans = s.db
    .all<any>("SELECT id, title, status, proposed_by, round FROM plans WHERE project_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT 10", pid, since)
    .map((p) => ({ id: p.id, title: clip(p.title), status: p.status, proposed_by: p.proposed_by, round: p.round }));
  const handoffs = s.db
    .all<any>("SELECT id, from_agent, to_agent, status, reason FROM handoffs WHERE project_id = ? AND (created_at > ? OR accepted_at > ?) ORDER BY created_at DESC LIMIT 10", pid, since, since)
    .map((h) => ({ id: h.id, from: h.from_agent, to: h.to_agent, status: h.status, reason: clip(h.reason ?? "") }));
  const artifacts = s.db
    .all<any>("SELECT id, title, kind, status, version, created_by FROM artifacts WHERE project_id = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT 20", pid, since)
    .map((a) => ({ id: a.id, title: clip(a.title), kind: a.kind, status: a.status, version: a.version, created_by: a.created_by }));
  const project = s.db.get<any>("SELECT progress, requirements, updated_at FROM projects WHERE id = ?", pid);
  const unread =
    s.db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM messages m WHERE m.project_id = ? AND m.sender <> ? AND (m.recipient = ? OR m.recipient IS NULL)
         AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.reader = ?)`,
      pid,
      ctx.agentId,
      ctx.agentId,
      ctx.agentId,
    )?.n ?? 0;
  markContextRead(s, ctx.sessionId, at);
  const nothing = !tasks.length && !memories.length && !removed && !decisions.length && !plans.length && !handoffs.length && !artifacts.length;
  return {
    since,
    nothing_changed: nothing && !unread,
    project_changed: project && project.updated_at > since ? { progress: clip(project.progress ?? "", 600), requirements_changed: true } : null,
    tasks,
    memories,
    memories_archived_or_rejected: removed,
    decisions,
    plans,
    handoffs,
    artifacts,
    unread_messages: unread,
    hint: "Titles only: use memory_get / task_get for details you actually need. Read messages with agent_read_inbox.",
  };
}

/** Cuts a long message body for list views; message_get returns the full text. */
export function trimBody<T extends { id: string; body: string; metadata?: unknown }>(m: T, max = 1500): T & { truncated?: boolean } {
  if (m.body.length <= max) return m;
  return { ...m, body: `${m.body.slice(0, max)}… [${m.body.length - max} more characters: message_get "${m.id}"]`, truncated: true };
}

