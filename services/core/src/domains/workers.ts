// Workers: helpers Brimtail starts for Claude or Codex while they're busy. A worker does one job (a
// review or a task), gives the result back and loses its access. This file knows who the workers
// are, what each may touch, and what was theirs; workers.ts (one folder up) starts and ends them.
// A worker's session belongs to "claude" or "codex", so every existing rule counts for it; only its
// name is its own (sessions.worker). The rules here come from that session, never from an argument.
import type { AgentId, WorkerInfo } from "@brimtail/shared-types";
import { conflict, forbidden } from "../errors.js";
import type { Studio } from "../studio.js";

const NAME: Record<string, string> = { claude: "Claude", codex: "Codex", user: "You", system: "Brimtail" };

export type WorkerJob = "review" | "task";
export interface WorkerRow {
  id: string;
  project_id: string;
  agent: AgentId;
  number: number;
  name: string;
  session_id: string;
  run_id: string | null;
  job: WorkerJob;
  /** The task it does, or the task whose work it reviews. */
  task_id: string;
  status: "running" | "done" | "unfinished" | "failed" | "stopped";
  started_at: string;
  ended_at: string | null;
  model: string | null;
}

/** The worker's name for a worker's session, null for everyone else. */
export const workerName = (s: Studio, sessionId: string | null | undefined): string | null =>
  sessionId ? s.db.get<{ w: string | null }>("SELECT worker AS w FROM sessions WHERE id = ?", sessionId)?.w ?? null : null;

/** Who to name in a text: "Codex-Worker-1", or simply "Codex". */
export const nameOf = (s: Studio, sessionId: string | null | undefined, agent: string): string => workerName(s, sessionId) ?? NAME[agent] ?? agent;

/** The worker this session is (running ones only), or null. */
export const workerOf = (s: Studio, sessionId: string | null | undefined): WorkerRow | null =>
  sessionId ? s.db.get<any>("SELECT * FROM workers WHERE session_id = ? AND status = 'running'", sessionId) ?? null : null;

export const runningWorkers = (s: Studio, projectId: string, agent?: AgentId): WorkerRow[] =>
  s.db.all<any>(`SELECT * FROM workers WHERE project_id = ? AND status = 'running'${agent ? " AND agent = ?" : ""} ORDER BY started_at`, projectId, ...(agent ? [agent] : []));

/** For the screens: who is running, on what. */
export const workerInfo = (s: Studio, projectId: string): WorkerInfo[] =>
  runningWorkers(s, projectId).map((w) => ({
    id: w.id,
    name: w.name,
    agent: w.agent,
    job: w.job,
    session_id: w.session_id,
    task_id: w.task_id,
    title: s.db.get<{ title: string }>("SELECT title FROM tasks WHERE id = ?", w.task_id)?.title ?? "",
    model: w.model,
    started_at: w.started_at,
  }));

/** Is this queue item a worker's job? (A review task counts for the work it reviews.) */
const isJob = (w: WorkerRow, t: { id: string; kind?: string; review_of?: string | null }) =>
  w.job === "review" ? t.id === w.task_id || t.review_of === w.task_id : t.id === w.task_id;

/** The queue for this session: a worker sees only its job; its main AI doesn't see what workers do. */
export function queueFor<T extends { id: string; kind?: string; review_of?: string | null; step: string }>(s: Studio, projectId: string, agent: AgentId, sessionId: string | null | undefined, queue: T[]): T[] {
  if (workerName(s, sessionId)) {
    const me = workerOf(s, sessionId);
    return me ? queue.filter((t) => isJob(me, t)) : [];
  }
  const taken = runningWorkers(s, projectId, agent);
  return taken.length ? queue.filter((t) => !taken.some((w) => isJob(w, t))) : queue;
}

/** Things only a main AI does: planning, handing out or passing on work, and speaking for the project. */
const NOT_FOR_WORKERS = new Set([
  "plan_propose", "plan_respond", "task_create", "task_transfer", "task_ask_for_help", "handoff_create", "handoff_accept",
  "agent_read_inbox", "project_update_progress", "usage_report_limit", "brimtail_sync", "artifact_review", "playbook_save", "playbook_suggest",
  "computer_ask", "computer_open", "computer_look", "computer_do", "computer_done",
]);
/** Tools that act on one task (task_id). */
const ON_A_TASK = new Set(["task_claim", "task_update", "task_complete", "task_release", "task_self_assess", "agent_request_review", "agent_submit_review", "review_respond", "task_transfer", "task_ask_for_help", "handoff_create"]);
const REVIEW_ONLY = new Set(["agent_submit_review"]);

/**
 * Checked before every tool: a worker only does its own job, and its main AI leaves that job alone.
 */
export function workerGate(s: Studio, ctx: { sessionId: string; projectId: string; agentId: AgentId }, tool: string, args: any) {
  const taskId = typeof args?.task_id === "string" ? args.task_id : null;
  if (workerName(s, ctx.sessionId)) {
    const me = workerOf(s, ctx.sessionId);
    if (!me) throw forbidden("Your job is over: stop now.");
    if (NOT_FOR_WORKERS.has(tool)) throw forbidden(`You're a worker with one job, so ${tool} is for ${NAME[me.agent]}. Do your job, or stop: Brimtail gives it back to ${NAME[me.agent]} with your notes.`);
    if (tool === "agent_send_message" && args?.kind === "completion") throw forbidden(`The final summary comes from ${NAME[me.agent]}, not from a worker. Send a normal message.`);
    if (!ON_A_TASK.has(tool) || !taskId) return;
    if (taskId !== me.task_id) throw forbidden(`Your one job is ${me.job === "review" ? "the review of " : ""}${me.task_id}. Leave other tasks alone.`);
    if (REVIEW_ONLY.has(tool) !== (me.job === "review")) throw forbidden(me.job === "review" ? "You're only here to review this: check it, then answer with agent_submit_review." : "You did this work, so the other AI reviews it (agent_request_review).");
    return;
  }
  if (!ON_A_TASK.has(tool) || !taskId) return;
  const w = runningWorkers(s, ctx.projectId, ctx.agentId).find((x) => x.task_id === taskId);
  if (w && (w.job === "task" || REVIEW_ONLY.has(tool))) throw conflict(`${w.name} is ${w.job === "review" ? "reviewing" : "doing"} this right now, so leave it. You hear when it's done. Carry on with your own work.`);
}
