// Auto fresh starts: when an agent's CLI conversation gets big, or it finished a task, Brimtail starts
// it in a new conversation to save usage. The resume pack is what that new conversation gets so the
// agent picks up exactly where it was, as good at its jobs as before: its current task and latest
// checkpoint, the lessons for that task's skill, the memories linked to it, recent decisions and
// the last handoff to it. Everything else it looks up only when needed.
import type { AgentId, Task } from "@brimtail/shared-types";
import { json } from "../db.js";
import type { Studio } from "../studio.js";
import { getTask } from "./tasks.js";
import { lessonsFor } from "./learning.js";

/** When a conversation is "too big" (set by Brimtail, not by the user). */
export const FRESH_LIMITS: { runs: number; tokens: Record<AgentId, number> } = { runs: 12, tokens: { claude: 150_000, codex: 120_000 } };

/**
 * Should this wake-up start a new conversation? Yes after a task of the agent was finished (by itself, or
 * by someone else's approval), cancelled or handed off since the conversation's last run, or once the conversation passed the size limits.
 */
export function shouldStartFresh(s: Studio, sessionId: string, agent: AgentId, projectId: string): { fresh: boolean; why: string } {
  const ses = s.db.get<{ cli_session: string | null; cli_runs: number; cli_tokens: number }>("SELECT cli_session, cli_runs, cli_tokens FROM sessions WHERE id = ?", sessionId);
  if (!ses?.cli_session) return { fresh: false, why: "" };
  if (ses.cli_runs >= FRESH_LIMITS.runs) return { fresh: true, why: `the conversation reached ${ses.cli_runs} runs` };
  if (ses.cli_tokens >= FRESH_LIMITS.tokens[agent]) return { fresh: true, why: "the conversation got large" };
  const last = s.db.get<{ t: string }>("SELECT MAX(started_at) t FROM managed_runs WHERE session_id = ? AND cli_session = ?", sessionId, ses.cli_session)?.t;
  if (last) {
    const done = s.db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM task_events e JOIN tasks t ON t.id = e.task_id
       WHERE t.project_id = ?1 AND e.created_at >= ?3 AND e.actor = ?2 AND e.kind IN ('completed','transfer')
         AND NOT EXISTS (SELECT 1 FROM sessions x WHERE x.id = e.session_id AND x.worker IS NOT NULL)`,
      projectId,
      agent,
      last,
    )?.n;
    if (done) return { fresh: true, why: "it finished a task" };
    // Its task was closed by someone else, or its review ended (a review task completes by itself): you (or the other agent) approved it, or it was cancelled.
    // Not while it's in the middle of another task: it needs what it has in mind there.
    const closed = s.db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM task_events e JOIN tasks t ON t.id = e.task_id
       WHERE t.project_id = ?1 AND t.assigned_agent = ?2 AND e.created_at >= ?3 AND e.actor <> ?2
         AND (e.kind = 'completed' OR (e.kind = 'status' AND json_extract(e.details, '$.to') = 'cancelled'))
         AND t.status IN ('completed','cancelled')`,
      projectId,
      agent,
      last,
    )?.n;
    const busy = s.db.get("SELECT 1 FROM tasks WHERE project_id = ? AND assigned_agent = ? AND status IN ('in_progress','testing') AND owner_session_id = ?", projectId, agent, sessionId);
    if (closed && !busy) return { fresh: true, why: "its task was closed" };
  }
  return { fresh: false, why: "" };
}

/** What a fresh conversation needs to carry on, kept short (about 1,000 tokens at most). */
export function resumePack(s: Studio, projectId: string, agent: AgentId): string {
  const lines: string[] = [];
  const tasks = s.db
    .all<{ id: string }>(
      "SELECT id FROM tasks WHERE project_id = ? AND assigned_agent = ? AND status IN ('in_progress','under_review','testing','assigned','planned','blocked') ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'under_review' THEN 1 WHEN 'testing' THEN 1 ELSE 2 END, updated_at DESC LIMIT 4",
      projectId,
      agent,
    )
    .map((r) => getTask(s, projectId, r.id));
  const current: Task | undefined = tasks[0];
  if (current) {
    lines.push(`Your current task: "${current.title}" (${current.id}, ${current.status.replace(/_/g, " ")}, skill ${current.skill_area ?? "general"}).`);
    if (current.progress) lines.push(`Progress so far: ${current.progress.slice(0, 400)}`);
    const open = current.acceptance_criteria.filter((c) => !c.done).map((c) => c.text);
    if (open.length) lines.push(`Still to do: ${open.join("; ").slice(0, 400)}`);
    if (tasks.length > 1) lines.push(`Next: ${tasks.slice(1).map((t) => `"${t.title}" (${t.status.replace(/_/g, " ")})`).join(", ")}.`);
  } else lines.push("You have no open task right now.");
  const cp = s.db.get<any>("SELECT summary, created_at FROM checkpoints WHERE project_id = ? AND agent = ? AND NOT EXISTS (SELECT 1 FROM sessions x WHERE x.id = checkpoints.session_id AND x.worker IS NOT NULL) ORDER BY created_at DESC LIMIT 1", projectId, agent);
  if (cp) lines.push(`Your last checkpoint (${cp.created_at.slice(0, 16).replace("T", " ")}): ${String(cp.summary).slice(0, 600)}`);
  const ho = s.db.get<any>("SELECT reason, package, status FROM handoffs WHERE project_id = ? AND to_agent = ? AND status IN ('pending','accepted') ORDER BY created_at DESC LIMIT 1", projectId, agent);
  if (ho) {
    const p = json<any>(ho.package, {});
    lines.push(`Last handoff to you (${ho.status}): ${String(p.next_action ?? p.next_steps ?? ho.reason ?? "").slice(0, 300)}`);
  }
  if (current) {
    const l = lessonsFor(s, projectId, current);
    const items = [...l.checklist.slice(0, 6).map((x) => `${x.title}${x.repeats > 1 ? ` (x${x.repeats})` : ""}`), ...l.examples.slice(0, 1).map((x) => `example: ${x.title}`)];
    if (items.length) lines.push(`Lessons for ${l.skill}: ${items.join("; ").slice(0, 700)}`);
    const mems = current.related_memories.slice(0, 5).map((id) => s.db.get<any>("SELECT title FROM memories WHERE id = ? AND project_id = ?", id, projectId)?.title).filter(Boolean);
    if (mems.length) lines.push(`Memories linked to it: ${mems.join("; ")}.`);
  }
  const dec = s.db.all<any>("SELECT title, answer, status FROM decisions WHERE project_id = ? AND (status = 'open' OR answered_at >= datetime('now','-3 days')) ORDER BY created_at DESC LIMIT 3", projectId);
  if (dec.length) lines.push(`Recent decisions: ${dec.map((d) => (d.status === "open" ? `${d.title} (waiting for the user)` : `${d.title}: ${d.answer}`)).join("; ").slice(0, 400)}.`);
  return [
    "This is a fresh conversation (Brimtail starts one when a conversation gets big or a task is done, to save usage). Pick up from here; look things up only when you need them:",
    ...lines.map((l) => `- ${l}`),
  ].join("\n");
}
