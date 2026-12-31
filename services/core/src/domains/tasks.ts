import { closeReviewQuestions } from "./reviewQuestions.js";
import type { AcceptanceCriterion, AgentId, SkillArea, Task, TaskEvent, TaskPriority, TaskStatus } from "@brimtail/shared-types";
import { AGENT_IDS, SKILL_AREAS, TASK_PRIORITIES, TASK_STATUSES } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { findSecret } from "../secrets.js";
import { SYSTEM, USER, type Actx, type Studio } from "../studio.js";
import { getProject, updateProject } from "./projects.js";
import { normalizeLockPath } from "./locks.js";
import { sendMessage } from "./messages.js";
import { inferSkill, keepExample, leaveLesson, learnFromCompletion, learnFromReview } from "./learning.js";
import { skillFeedback } from "./skills.js";
import { checkPlansFinished } from "./duties.js";
import { queueFor, workerName } from "./workers.js";

/**
 * Releases only the locks on THIS task's files (its related_files) held by this session.
 * Locks for the agent's other in-progress work stay put.
 */
function releaseTaskLocks(s: Studio, t: Task, sessionId: string | null) {
  if (!sessionId) return;
  let released = 0;
  for (const f of t.related_files) {
    let p: string;
    try {
      p = normalizeLockPath(f);
    } catch {
      continue;
    }
    released += Number(s.db.run("DELETE FROM file_locks WHERE project_id = ? AND session_id = ? AND path = ?", t.project_id, sessionId, p).changes);
  }
  if (released) s.emit({ topic: "locks", project_id: t.project_id });
  releaseIdleLocks(s, t.project_id, sessionId, t.id);
}

/**
 * A session with no unfinished task of its own doesn't need any lock it still holds (files outside a
 * task's list, like evidence screenshots): they're leftovers, so they go. Returns how many.
 */
export function releaseIdleLocks(s: Studio, projectId: string, sessionId: string, exceptTaskId = "") {
  const otherOpen = s.db.get<any>(
    `SELECT 1 FROM tasks WHERE project_id = ? AND owner_session_id = ? AND id <> ? AND status IN (${OPEN.map(() => "?").join(",")}) LIMIT 1`,
    projectId, sessionId, exceptTaskId, ...OPEN,
  );
  if (otherOpen) return 0;
  const n = Number(s.db.run("DELETE FROM file_locks WHERE project_id = ? AND session_id = ?", projectId, sessionId).changes);
  if (n) s.emit({ topic: "locks", project_id: projectId });
  return n;
}

export interface TaskInput {
  title: string;
  description?: string;
  priority?: TaskPriority;
  status?: TaskStatus;
  assigned_agent?: AgentId | null;
  acceptance_criteria?: (string | AcceptanceCriterion)[];
  related_files?: string[];
  related_memories?: string[];
  depends_on?: string[];
  milestone?: string | null;
  start_date?: string | null;
  target_date?: string | null;
  skill_area?: SkillArea | null;
  /** A review task: its only job is reviewing this task or artifact (it completes by itself once both agents agree). */
  review_of?: string | null;
}

const isAgent = (a: Actx) => a.actor === "codex" || a.actor === "claude";
const OPEN: TaskStatus[] = ["backlog", "planned", "assigned", "in_progress", "blocked", "under_review", "testing"];

function rowToTask(s: Studio, r: any): Task {
  const rev = s.db.get<any>("SELECT actor, details, created_at FROM task_events WHERE task_id = ? AND kind = 'review' ORDER BY created_at DESC, rowid DESC LIMIT 1", r.id);
  const verdict = rev ? json<any>(rev.details, {}).verdict : null;
  const owner = workerName(s, r.owner_session_id);
  return {
    ...(owner ? { owner_name: owner } : {}),
    last_review: rev && verdict ? { verdict, by: rev.actor, at: rev.created_at } : null,
    ...r,
    acceptance_criteria: json(r.acceptance_criteria, []),
    related_files: json(r.related_files, []),
    related_memories: json(r.related_memories, []),
    completion_override: !!r.completion_override,
    kind: r.kind === "review" ? "review" : "work",
    review_of: r.review_of ?? null,
    depends_on: s.db
      .all<{ depends_on_id: string }>("SELECT depends_on_id FROM task_dependencies WHERE task_id = ?", r.id)
      .map((x) => x.depends_on_id),
  };
}

export function getTask(s: Studio, projectId: string, id: string): Task {
  const r = s.db.get("SELECT * FROM tasks WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Task");
  return rowToTask(s, r);
}

export function listTasks(
  s: Studio,
  projectId: string,
  f: { status?: TaskStatus; agent?: string; openOnly?: boolean } = {},
): Task[] {
  const where = ["project_id = ?"];
  const params: string[] = [projectId];
  if (f.status) {
    where.push("status = ?");
    params.push(f.status);
  }
  if (f.agent) {
    where.push("assigned_agent = ?");
    params.push(f.agent);
  }
  if (f.openOnly) where.push(`status IN (${OPEN.map(() => "?").join(",")})`), params.push(...OPEN);
  return s.db
    .all(
      `SELECT * FROM tasks WHERE ${where.join(" AND ")}
       ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, created_at`,
      ...params,
    )
    .map((r) => rowToTask(s, r));
}

export function addEvent(s: Studio, t: { id: string; project_id: string }, kind: string, a: Actx, details: Record<string, unknown> = {}) {
  s.db.run(
    "INSERT INTO task_events (id, task_id, project_id, kind, actor, session_id, details, created_at) VALUES (?,?,?,?,?,?,?,?)",
    newId("tev"),
    t.id,
    t.project_id,
    kind,
    a.actor,
    a.sessionId,
    JSON.stringify(details),
    now(),
  );
  if (kind === "completed" || (kind === "status" && details.to === "cancelled") || (kind === "review" && details.verdict === "approved"))
    closeReviewQuestions(s, t.id);
}

export function listTaskEvents(s: Studio, projectId: string, taskId: string): TaskEvent[] {
  getTask(s, projectId, taskId);
  return s.db
    .all<any>("SELECT *, (SELECT worker FROM sessions x WHERE x.id = task_events.session_id) AS actor_name FROM task_events WHERE task_id = ? AND project_id = ? ORDER BY created_at", taskId, projectId)
    .map((r) => ({ ...r, details: json(r.details, {}) }));
}

const normCriteria = (c?: (string | AcceptanceCriterion)[]): AcceptanceCriterion[] =>
  (c ?? []).map((x) => (typeof x === "string" ? { text: x, done: false } : { text: String(x.text), done: !!x.done })).filter((x) => x.text.trim());

function checkRefs(s: Studio, projectId: string, input: Partial<TaskInput>, selfId?: string) {
  if (input.skill_area && !(SKILL_AREAS as readonly string[]).includes(input.skill_area)) throw invalid(`skill_area must be one of: ${SKILL_AREAS.join(", ")}`);
  for (const mid of input.related_memories ?? [])
    if (!s.db.get("SELECT 1 FROM memories WHERE id = ? AND project_id = ?", mid, projectId)) throw notFound(`Memory ${mid}`);
  for (const tid of input.depends_on ?? []) {
    if (tid === selfId) throw invalid("A task cannot depend on itself");
    if (!s.db.get("SELECT 1 FROM tasks WHERE id = ? AND project_id = ?", tid, projectId)) throw notFound(`Task ${tid}`);
  }
  if (input.priority && !TASK_PRIORITIES.includes(input.priority)) throw invalid("Unknown priority");
  if (input.status && !TASK_STATUSES.includes(input.status)) throw invalid("Unknown status");
  if (input.assigned_agent && !AGENT_IDS.includes(input.assigned_agent)) throw invalid("Unknown agent");
  const secret = findSecret(s, input.title, input.description);
  if (secret) throw invalid(`Rejected: text looks like it contains a ${secret}`);
}

function wouldCycle(s: Studio, taskId: string, deps: string[]): boolean {
  const seen = new Set<string>();
  const stack = [...deps];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const d of s.db.all<{ depends_on_id: string }>("SELECT depends_on_id FROM task_dependencies WHERE task_id = ?", cur))
      stack.push(d.depends_on_id);
  }
  return false;
}

export function createTask(s: Studio, projectId: string, input: TaskInput, a: Actx = USER): Task {
  getProject(s, projectId);
  if (!input.title?.trim()) throw invalid("Task title is required");
  checkRefs(s, projectId, input);
  if (input.status === "completed") throw invalid("A new task cannot start as completed");
  const id = newId("tsk");
  const t = now();
  const status = input.status ?? (input.assigned_agent ? "assigned" : "backlog");
  s.db.tx(() => {
    s.db.run(
      `INSERT INTO tasks (id, project_id, title, description, priority, status, assigned_agent, acceptance_criteria, related_files, related_memories,
                          milestone, start_date, target_date, created_by, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      projectId,
      input.title.trim(),
      input.description ?? "",
      input.priority ?? "medium",
      status,
      input.assigned_agent ?? null,
      JSON.stringify(normCriteria(input.acceptance_criteria)),
      JSON.stringify(input.related_files ?? []),
      JSON.stringify(input.related_memories ?? []),
      input.milestone ?? null,
      input.start_date ?? null,
      input.target_date ?? null,
      a.actor,
      t,
      t,
    );
    for (const d of input.depends_on ?? []) s.db.run("INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?,?)", id, d);
    // Every task gets a skill (worked out from its text if nobody said), so its lessons can find it.
    s.db.run("UPDATE tasks SET skill_area = ? WHERE id = ?", input.skill_area ?? inferSkill(`${input.title} ${input.description ?? ""}`), id);
    if (input.review_of) s.db.run("UPDATE tasks SET kind = 'review', review_of = ? WHERE id = ?", input.review_of, id);
    addEvent(s, { id, project_id: projectId }, "created", a, { status });
  });
  s.log(a, projectId, "task.create", { type: "task", id }, { title: input.title });
  s.emit({ topic: "tasks", project_id: projectId });
  return getTask(s, projectId, id);
}

function assertOwner(task: Task, a: Actx) {
  if (!isAgent(a)) return;
  if (task.owner_session_id !== a.sessionId)
    throw forbidden(
      task.owner_session_id
        ? "This task is owned by another session. Coordinate through messages or a handoff instead of editing it."
        : "Claim this task (task_claim) before changing it.",
    );
}

function criteriaMet(t: Task) {
  return t.acceptance_criteria.length > 0 && t.acceptance_criteria.every((c) => c.done);
}

export function updateTask(
  s: Studio,
  projectId: string,
  id: string,
  patch: Partial<TaskInput> & { progress?: string; progress_pct?: number; acceptance_criteria?: (string | AcceptanceCriterion)[] },
  a: Actx = USER,
): Task {
  const cur = getTask(s, projectId, id);
  assertOwner(cur, a);
  checkRefs(s, projectId, patch, id);
  if (patch.status === "completed") throw invalid("Use task_complete (agents) or Complete (user) to finish a task");
  if (isAgent(a) && cur.status === "under_review" && patch.status && patch.status !== cur.status)
    throw conflict("This task is waiting for its review, so its status can't change until that's answered. Changed something since? Ask for the review again (agent_request_review).");
  if (isAgent(a) && patch.assigned_agent !== undefined) throw forbidden("Agents reassign work with task_transfer");
  if (patch.depends_on && wouldCycle(s, id, patch.depends_on)) throw invalid("That dependency would create a cycle");
  const criteria = patch.acceptance_criteria ? normCriteria(patch.acceptance_criteria) : cur.acceptance_criteria;
  const pct = patch.progress_pct === undefined ? cur.progress_pct : Math.max(0, Math.min(100, Math.round(patch.progress_pct)));
  s.db.tx(() => {
    s.db.run(
      `UPDATE tasks SET title=?, description=?, priority=?, status=?, assigned_agent=?, acceptance_criteria=?, progress=?, progress_pct=?,
                        related_files=?, related_memories=?, milestone=?, start_date=?, target_date=?, updated_at=? WHERE id=? AND project_id=?`,
      patch.title?.trim() || cur.title,
      patch.description ?? cur.description,
      patch.priority ?? cur.priority,
      patch.status ?? cur.status,
      patch.assigned_agent !== undefined ? patch.assigned_agent : cur.assigned_agent,
      JSON.stringify(criteria),
      patch.progress ?? cur.progress,
      pct,
      JSON.stringify(patch.related_files ?? cur.related_files),
      JSON.stringify(patch.related_memories ?? cur.related_memories),
      patch.milestone !== undefined ? patch.milestone : cur.milestone,
      patch.start_date !== undefined ? patch.start_date : cur.start_date,
      patch.target_date !== undefined ? patch.target_date : cur.target_date,
      now(),
      id,
      projectId,
    );
    if (patch.skill_area !== undefined) s.db.run("UPDATE tasks SET skill_area = ? WHERE id = ?", patch.skill_area, id);
    if (patch.depends_on) {
      s.db.run("DELETE FROM task_dependencies WHERE task_id = ?", id);
      for (const d of patch.depends_on) s.db.run("INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?,?)", id, d);
    }
    if (patch.status && patch.status !== cur.status) {
      if (cur.status === "completed") {
        // Moving a completed task to any other status reopens it (user only: agents can't
        // edit completed tasks because they no longer own them).
        s.db.run("UPDATE tasks SET completed_at = NULL, completion_override = 0, owner_session_id = NULL WHERE id = ?", id);
        addEvent(s, cur, "reopened", a, { from: "completed", to: patch.status });
      } else addEvent(s, cur, "status", a, { from: cur.status, to: patch.status });
    }
    if (patch.progress !== undefined || patch.progress_pct !== undefined)
      addEvent(s, cur, "progress", a, { progress: patch.progress, pct });
  });
  s.log(a, projectId, "task.update", { type: "task", id }, { fields: Object.keys(patch) });
  s.emit({ topic: "tasks", project_id: projectId });
  return getTask(s, projectId, id);
}

/** The answer agents get when they try to do paperwork on a review task. */
export const REVIEW_TASK_NOTE =
  "This is a review task: you don't claim, rate or complete it, and nobody reviews it. Review the work it points to (review_of) with agent_submit_review or artifact_review, discuss each point with the author until you agree, and approve. The review task then completes by itself. If you can't do it (for example you did the work it reviews), pass it on with task_transfer.";

/**
 * The look this task waits for: a task it depends on asked the user to choose a design, and there's no
 * go-ahead yet (still open, or the user wants changes). A dismissed question, or a look approved later
 * in a new question by the same agent, no longer holds anything up. Null = nothing to wait for.
 */
export function waitingForLook(s: Studio, projectId: string, dependsOn: string[]): string | null {
  for (const dep of dependsOn) {
    const d = s.db.get<any>(
      "SELECT rowid AS n, title, status, answer, options, raised_by FROM decisions WHERE project_id = ? AND kind = 'concept_approval' AND ref_type = 'task' AND ref_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      projectId,
      dep,
    );
    if (!d || d.status === "cancelled" || (d.status === "answered" && lookApproved(d))) continue;
    if (d.status === "answered") {
      const later = s.db.all<any>("SELECT status, answer, options FROM decisions WHERE project_id = ? AND kind = 'concept_approval' AND raised_by = ? AND rowid > ?", projectId, d.raised_by, d.n);
      if (later.some((x) => x.status === "cancelled" || (x.status === "answered" && lookApproved(x)))) continue;
    }
    return d.title;
  }
  return null;
}
const lookApproved = (d: { answer: string | null; options: string }) =>
  /^looks good/i.test(d.answer ?? "") || (!/^try again/i.test(d.answer ?? "") && json<{ label: string }[]>(d.options, []).some((o) => o.label === d.answer));

/** The user chose the look: tasks that only waited for that are announced (the concept task may be long done). */
export function notifyLookChosen(s: Studio, projectId: string, agent: AgentId | null, conceptTaskId: string | null) {
  const concepts = new Set(
    s.db.all<{ id: string }>("SELECT DISTINCT ref_id AS id FROM decisions WHERE project_id = ? AND kind = 'concept_approval' AND ref_type = 'task' AND raised_by = ?", projectId, agent ?? "").map((x) => x.id),
  );
  if (conceptTaskId) concepts.add(conceptTaskId);
  const told = new Set<string>();
  for (const id of concepts) if (s.db.get<any>("SELECT status FROM tasks WHERE id = ? AND project_id = ?", id, projectId)?.status === "completed") announceReady(s, projectId, id, told);
}

export function claimTask(s: Studio, projectId: string, id: string, a: Actx & { agentId: AgentId }): Task {
  const t = getTask(s, projectId, id);
  if (t.kind === "review" && isAgent(a)) throw invalid(REVIEW_TASK_NOTE);
  if (!OPEN.includes(t.status)) throw conflict(`Task is ${t.status}`);
  if (t.owner_session_id && t.owner_session_id !== a.sessionId) throw conflict("Task is already claimed by another session");
  if (t.assigned_agent && t.assigned_agent !== a.agentId) throw conflict(`Task is assigned to ${t.assigned_agent}`);
  // A task the user skipped (cancelled) no longer holds up what depended on it.
  const blocking = t.depends_on.filter((d) => !["completed", "cancelled"].includes(getTask(s, projectId, d).status));
  if (blocking.length) throw conflict(`Task depends on unfinished tasks: ${blocking.join(", ")}`);
  const look = isAgent(a) ? waitingForLook(s, projectId, t.depends_on) : null;
  if (look) throw conflict(`This task waits for the user's answer to "${look}" (Team, Your decisions). Brimtail tells you when it's ready. Do work that doesn't depend on the look, or stop here.`);
  // Reviews come before new work, or the other agent waits. Picking a started task back up is fine.
  if (isAgent(a) && !STARTED.includes(t.status)) {
    const reviews = taskQueue(s, projectId, a.agentId, a.sessionId).filter((q) => q.step === "2_review" && (q.kind !== "review" || q.review_of));
    if (reviews.length)
      throw conflict(
        `A review is waiting for you: ${reviews.map((q) => `"${q.title}" (${q.review_of ?? q.id})`).join(", ")}. Review it first (agent_submit_review), then claim this task.`,
      );
  }
  const status: TaskStatus = ["backlog", "planned", "assigned"].includes(t.status) ? "in_progress" : t.status;
  s.db.tx(() => {
    // Conditional update = atomic claim; two sessions racing cannot both win.
    const res = s.db.run(
      "UPDATE tasks SET owner_session_id=?, assigned_agent=?, status=?, updated_at=? WHERE id=? AND project_id=? AND (owner_session_id IS NULL OR owner_session_id = ?)",
      a.sessionId,
      a.agentId,
      status,
      now(),
      id,
      projectId,
      a.sessionId,
    );
    if (Number(res.changes) !== 1) throw conflict("Task was claimed by another session");
    addEvent(s, t, "claim", a, { status });
  });
  s.log(a, projectId, "task.claim", { type: "task", id });
  s.emit({ topic: "tasks", project_id: projectId });
  return getTask(s, projectId, id);
}

export function releaseTask(s: Studio, projectId: string, id: string, note: string, a: Actx): Task {
  const t = getTask(s, projectId, id);
  assertOwner(t, a);
  s.db.tx(() => {
    s.db.run(
      "UPDATE tasks SET owner_session_id=NULL, status=CASE WHEN status IN ('in_progress','testing','blocked') THEN 'planned' ELSE status END, updated_at=? WHERE id=? AND project_id=?",
      now(),
      id,
      projectId,
    );
    releaseTaskLocks(s, t, a.sessionId);
    addEvent(s, t, "release", a, { note });
  });
  s.log(a, projectId, "task.release", { type: "task", id }, { note });
  s.emit({ topic: "tasks", project_id: projectId });
  s.emit({ topic: "locks", project_id: projectId });
  return getTask(s, projectId, id);
}

/** Statuses that mean someone has actually started working on a task. */
export const STARTED: TaskStatus[] = ["in_progress", "testing", "blocked"];

export function transferTask(s: Studio, projectId: string, id: string, toAgent: AgentId, note: string, a: Actx): Task {
  if (!AGENT_IDS.includes(toAgent)) throw invalid("Unknown agent");
  const t = getTask(s, projectId, id);
  if (t.kind === "review" && isAgent(a)) {
    // Review tasks aren't claimed: the agent holding one can pass it on, but never to the agent
    // whose work it reviews.
    if (t.assigned_agent !== a.actor) throw forbidden(`This review task is assigned to ${t.assigned_agent ?? "nobody"}`);
    const author = t.review_of ? s.db.get<{ a: string | null }>("SELECT assigned_agent AS a FROM tasks WHERE id = ? AND project_id = ?", t.review_of, projectId)?.a : null;
    if (author && author === toAgent) throw invalid(`${toAgent} did the work this task reviews, so it can't review it`);
  } else assertOwner(t, a);
  moveTask(s, t, toAgent, note, a, a.sessionId);
  s.log(a, projectId, "task.transfer", { type: "task", id }, { to: toAgent });
  s.emit({ topic: "tasks", project_id: projectId });
  return getTask(s, projectId, id);
}

/**
 * Hands a task to the other agent. A started task remembers who started it (handed_off_from):
 * the new owner finishes it after its own work, and the agent that started it reviews it.
 */
function moveTask(s: Studio, t: Task, toAgent: AgentId, note: string, a: Actx, releaseFor: string | null) {
  const from = t.assigned_agent;
  const handedFrom = STARTED.includes(t.status) && from && from !== toAgent ? from : t.handed_off_from && t.handed_off_from !== toAgent ? t.handed_off_from : null;
  s.db.tx(() => {
    s.db.run(
      "UPDATE tasks SET assigned_agent=?, owner_session_id=NULL, status='assigned', handed_off_from=?, updated_at=? WHERE id=? AND project_id=?",
      toAgent,
      handedFrom,
      now(),
      t.id,
      t.project_id,
    );
    releaseTaskLocks(s, t, releaseFor);
    // Lessons handed to the old owner that it never got to use aren't left waiting for its opinion.
    if (from && from !== toAgent) s.db.run("DELETE FROM lesson_serves WHERE task_id = ? AND agent = ? AND useful IS NULL", t.id, from);
    addEvent(s, t, "transfer", a, { from, to: toAgent, note, handed_off: !!handedFrom });
    // The work changed hands: its new owner can't review it, so open review tasks for it held by the
    // new owner go to the other agent (nobody reviews their own work).
    if (t.kind !== "review") {
      const other = AGENT_IDS.find((x) => x !== toAgent)!;
      for (const r of s.db.all<any>(
        `SELECT id FROM tasks WHERE project_id = ? AND kind = 'review' AND review_of = ? AND assigned_agent = ? AND status IN (${OPEN.map(() => "?").join(",")})`,
        t.project_id,
        t.id,
        toAgent,
        ...OPEN,
      )) {
        s.db.run("UPDATE tasks SET assigned_agent=?, owner_session_id=NULL, updated_at=? WHERE id=?", other, now(), r.id);
        addEvent(s, getTask(s, t.project_id, r.id), "transfer", a, { from: toAgent, to: other, note: `The reviewed task moved to ${toAgent}, so ${other} reviews it now.` });
      }
    }
  });
}

/** Used by handoffs (automatic or an agent's own): moves one started task, no ownership check. */
export function handOffTask(s: Studio, projectId: string, id: string, toAgent: AgentId, note: string, a: Actx): Task {
  const t = getTask(s, projectId, id);
  moveTask(s, t, toAgent, note, a, t.owner_session_id);
  s.log(a, projectId, "task.handoff", { type: "task", id }, { to: toAgent });
  s.emit({ topic: "tasks", project_id: projectId });
  return getTask(s, projectId, id);
}

export interface CompletionNotes {
  summary?: string;
  what_worked?: string;
  what_didnt?: string;
  skills?: { name: string; source?: string; helped: boolean; note?: string }[];
}

/**
 * An agent says "complete" while its review is still open: the task stays open for the reviewer (it
 * would otherwise be closed before anyone could answer). What it ticked and what it learned are kept,
 * so an approval can finish the task without the agent coming back.
 */
export function completeAfterReview(s: Studio, projectId: string, id: string, input: CompletionNotes & { criteria_done?: number[] }, a: Actx): Task {
  const t = getTask(s, projectId, id);
  assertOwner(t, a);
  const { criteria_done, ...notes } = input;
  const criteria = t.acceptance_criteria.map((c, i) => ({ ...c, done: c.done || !!criteria_done?.includes(i) }));
  s.db.run("UPDATE tasks SET acceptance_criteria = ?, updated_at = ? WHERE id = ? AND project_id = ?", JSON.stringify(criteria), now(), id, projectId);
  addEvent(s, t, "completion_notes", a, { ...notes });
  s.emit({ topic: "tasks", project_id: projectId });
  return getTask(s, projectId, id);
}

/** What the agent learned, given with its review request; used once the task is approved. */
export function keepCompletionNotes(s: Studio, projectId: string, id: string, notes: CompletionNotes, a: Actx) {
  addEvent(s, getTask(s, projectId, id), "completion_notes", a, { ...notes });
}

/** The review it waited for was approved: the lessons it left with completeAfterReview count now. */
function applyCompletionNotes(s: Studio, projectId: string, id: string) {
  const e = s.db.get<any>(
    `SELECT actor, details FROM task_events WHERE task_id = ?1 AND kind = 'completion_notes'
       AND rowid > COALESCE((SELECT MAX(rowid) FROM task_events WHERE task_id = ?1 AND kind = 'review' AND json_extract(details, '$.verdict') = 'requested'), 0)
     ORDER BY rowid DESC LIMIT 1`,
    id,
  );
  if (!e || !(AGENT_IDS as readonly string[]).includes(e.actor)) return leaveLesson(s, projectId, getTask(s, projectId, id));
  const n = json<CompletionNotes>(e.details, {});
  try {
    learnFromCompletion(s, projectId, getTask(s, projectId, id), n, e.actor as AgentId);
    if (n.skills?.length) skillFeedback(s, projectId, e.actor, id, n.skills);
  } catch (err) {
    console.error("[core] learning:", err);
  }
}

/**
 * Completion requires every acceptance criterion to be checked.
 * Only the user can override (and the override is recorded).
 */
export function completeTask(
  s: Studio,
  projectId: string,
  id: string,
  input: { summary?: string; criteria_done?: number[]; override?: boolean },
  a: Actx = USER,
): Task {
  const t = getTask(s, projectId, id);
  if (t.kind === "review" && isAgent(a)) throw invalid(REVIEW_TASK_NOTE);
  assertOwner(t, a);
  if (t.status === "under_review" && isAgent(a)) throw conflict("This task is waiting for its review. It completes once it's approved.");
  if (input.override && a.actor !== "user") throw forbidden("Only the user can override acceptance criteria");
  // The plan gave this task a reviewer: it isn't done until that review approved it.
  if (
    isAgent(a) &&
    s.db.get("SELECT 1 FROM tasks WHERE project_id = ? AND kind = 'review' AND review_of = ? AND status NOT IN ('completed','cancelled')", projectId, id) &&
    !s.db.all<{ details: string }>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review'", id).some((e) => json<any>(e.details, {}).verdict === "approved")
  )
    throw conflict("The plan has a review for this task and it hasn't been approved yet. Ask for it with agent_request_review; the task completes by itself once it's approved.");
  const criteria = t.acceptance_criteria.map((c, i) => ({ ...c, done: c.done || !!input.criteria_done?.includes(i) }));
  const next = { ...t, acceptance_criteria: criteria };
  if (!input.override && !criteriaMet(next)) {
    const missing = criteria.filter((c) => !c.done).map((c) => c.text);
    throw conflict(
      criteria.length === 0
        ? "Task has no acceptance criteria. Add criteria (or the user can override) before completing."
        : `Acceptance criteria not met: ${missing.join("; ")}`,
    );
  }
  const t2 = now();
  s.db.tx(() => {
    s.db.run(
      "UPDATE tasks SET status='completed', acceptance_criteria=?, completion_override=?, progress_pct=100, completed_at=?, updated_at=?, owner_session_id=NULL WHERE id=? AND project_id=?",
      JSON.stringify(criteria),
      input.override ? 1 : 0,
      t2,
      t2,
      id,
      projectId,
    );
    releaseTaskLocks(s, t, a.sessionId);
    addEvent(s, t, "completed", a, { summary: input.summary ?? "", override: !!input.override });
  });
  s.log(a, projectId, "task.complete", { type: "task", id }, { override: !!input.override });
  s.notify(projectId, "task_completed", `Task completed: ${t.title}`, input.summary ?? "", "success");
  s.emit({ topic: "tasks", project_id: projectId });
  notifyUnblocked(s, projectId, id);
  const done = getTask(s, projectId, id);
  // Work a reviewer approved is kept as an example for its skill.
  const lastReview = s.db.get<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review' ORDER BY created_at DESC, rowid DESC LIMIT 1", id);
  if (lastReview && json<any>(lastReview.details, {}).verdict === "approved") {
    try {
      keepExample(s, projectId, done);
    } catch (e) {
      console.error("[core] learning:", e);
    }
  }
  // An agent's own lessons are saved by task_complete; when you close its task, Brimtail leaves one.
  if (!isAgent(a)) leaveLesson(s, projectId, done);
  return done;
}

/**
 * A task finished: every task that was waiting on it and is now ready gets a message to its agent,
 * which wakes that agent in managed mode (so nobody sits idle waiting for the other).
 */
export function notifyUnblocked(s: Studio, projectId: string, doneId: string) {
  noteFinished(s, projectId, doneId);
  settleNotes(s, projectId, doneId);
  announceReady(s, projectId, doneId);
  try {
    checkPlansFinished(s, projectId); // the plan's last task: its proposer wraps it up
  } catch (e) {
    console.error("[core] plan wrap-up check failed:", e);
  }
}

function announceReady(s: Studio, projectId: string, doneId: string, told = new Set<string>()) {
  try {
    const done = s.db.get<any>("SELECT title FROM tasks WHERE id = ?", doneId);
    const waiting = s.db.all<any>(
      "SELECT t.id FROM task_dependencies d JOIN tasks t ON t.id = d.task_id WHERE d.depends_on_id = ? AND t.project_id = ?",
      doneId,
      projectId,
    );
    for (const w of waiting) {
      const t = getTask(s, projectId, w.id);
      if (!t.assigned_agent || !OPEN.includes(t.status)) continue;
      const ready = t.depends_on.every((d) => ["completed", "cancelled"].includes(s.db.get<any>("SELECT status FROM tasks WHERE id = ?", d)?.status));
      if (!ready || told.has(t.id) || STARTED.includes(t.status) || t.status === "under_review") continue;
      if (waitingForLook(s, projectId, t.depends_on)) continue; // announced once the user has chosen
      told.add(t.id);
      const body =
        t.kind === "review"
          ? `"${done?.title ?? doneId}" is finished, so your review task "${t.title}" (${t.id}) is ready: review ${t.review_of ?? "the work"}, agree on it with the author, and approve. The review task completes by itself.`
          : `"${done?.title ?? doneId}" is finished, so your task "${t.title}" (${t.id}) is ready. Claim it and start.`;
      sendMessage(s, projectId, { recipient: t.assigned_agent, kind: "task_assignment", body, metadata: { task_id: t.id, unblocked_by: doneId } }, SYSTEM);
    }
  } catch (e) {
    console.error("[core] unblocked notice failed:", e);
  }
}

const STILL = "(?:still )?(?:in|under|waiting for|awaiting) (?:its )?review|in progress|being reviewed";
/**
 * A task is done, but its agent wrote "in review" on the board and in the progress notes before the
 * review (the usual order), and nobody comes back for that. Only the words right after the task's own
 * title change: its note card on a board, and a sentence in the progress that starts with it.
 */
export function settleNotes(s: Studio, projectId: string, id: string) {
  try {
    const t = getTask(s, projectId, id);
    if (t.kind === "review" || t.status !== "completed") return;
    const title = t.title.trim();
    for (const c of s.db.all<{ id: string; data: string }>("SELECT id, data FROM canvases WHERE project_id = ?", projectId)) {
      const data = json<any>(c.data, {});
      let changed = false;
      for (const k of data.cards ?? []) {
        if (k.kind !== "note" || typeof k.text !== "string") continue;
        const [first, ...rest] = k.text.split("\n");
        if (first.replace(/[*#_]/g, "").trim().toLowerCase() !== title.toLowerCase() || !rest.length) continue;
        const next = [first, ...rest.map((l: string) => l.replace(new RegExp(`^(.{0,40}?)\\b(?:${STILL})\\b`, "i"), "$1done"))].join("\n");
        if (next !== k.text) (k.text = next), (changed = true);
      }
      if (!changed) continue;
      s.db.run("UPDATE canvases SET data = ?, updated_at = ? WHERE id = ?", JSON.stringify(data), now(), c.id);
      s.emit({ topic: "canvas", project_id: projectId });
    }
    const cur = getProject(s, projectId).progress ?? "";
    const esc = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const next = cur.replace(new RegExp(`(${esc}["*]*(?: (?:is|are)|:| -)) (?:${STILL})\\b`, "gi"), "$1 done");
    if (next !== cur) updateProject(s, projectId, { progress: next }, SYSTEM);
  } catch (e) {
    console.error("[core] settling notes failed:", e);
  }
}

/**
 * A task outside any running plan is finished (a small extra you asked for): one line goes under the
 * project's progress notes, so the Overview doesn't stop at the last big plan.
 */
function noteFinished(s: Studio, projectId: string, id: string) {
  try {
    const t = getTask(s, projectId, id);
    if (t.kind === "review" || t.status !== "completed") return;
    const inPlan = s.db.all<{ ids: string }>("SELECT created_task_ids AS ids FROM plans WHERE project_id = ? AND status = 'agreed' AND wrap_up IN ('open','asked')", projectId).some((p) => p.ids.includes(id));
    const cur = getProject(s, projectId).progress ?? "";
    if (inPlan || !cur.trim() || cur.includes(t.title)) return;
    const MARK = "Finished since:";
    const [notes, since = ""] = cur.split(`\n\n${MARK}\n`);
    const lines = [...since.split("\n").filter(Boolean), `- ${t.title} (${new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" })})`].slice(-8);
    updateProject(s, projectId, { progress: `${notes}\n\n${MARK}\n${lines.join("\n")}` }, SYSTEM);
  } catch (e) {
    console.error("[core] progress note failed:", e);
  }
}

/**
 * The reviewer approved a task or an artifact: its review tasks (assigned to that reviewer) are done.
 * They complete by themselves; no claiming, self-rating or second review.
 */
export function completeReviewTasks(s: Studio, projectId: string, targetIds: string[], reviewer: string) {
  const ids = targetIds.filter(Boolean);
  if (!ids.length) return [];
  const rows = s.db.all<any>(
    `SELECT id FROM tasks WHERE project_id = ? AND kind = 'review' AND review_of IN (${ids.map(() => "?").join(",")})`,
    projectId,
    ...ids,
  );
  const finished: string[] = [];
  for (const r of rows) {
    const t = getTask(s, projectId, r.id);
    if (!OPEN.includes(t.status)) continue;
    // Whoever actually reviewed it gets the credit, even if the task still named the other agent.
    if (t.assigned_agent !== reviewer && (AGENT_IDS as readonly string[]).includes(reviewer)) {
      s.db.run("UPDATE tasks SET assigned_agent = ? WHERE id = ?", reviewer, t.id);
      addEvent(s, t, "transfer", { actor: "system", sessionId: null }, { from: t.assigned_agent, to: reviewer, note: `${reviewer} did the review.` });
    }
    const t2 = now();
    const criteria = t.acceptance_criteria.map((c) => ({ ...c, done: true }));
    s.db.run(
      "UPDATE tasks SET status='completed', acceptance_criteria=?, progress_pct=100, completed_at=?, updated_at=?, owner_session_id=NULL WHERE id=?",
      JSON.stringify(criteria),
      t2,
      t2,
      t.id,
    );
    addEvent(s, t, "completed", { actor: "system", sessionId: null }, { summary: "Review agreed: completed automatically." });
    s.log({ actor: "system", sessionId: null }, projectId, "task.complete", { type: "task", id: t.id }, { review_task: true });
    finished.push(t.id);
  }
  if (finished.length) s.emit({ topic: "tasks", project_id: projectId });
  for (const id of finished) notifyUnblocked(s, projectId, id);
  return finished;
}

/** The task's criteria, with those its author said were met in the latest review request ticked. */
function claimedCriteria(s: Studio, t: Task): AcceptanceCriterion[] {
  const e = s.db.get<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review' AND json_extract(details, '$.verdict') = 'requested' ORDER BY rowid DESC LIMIT 1", t.id);
  const met = e ? json<{ criteria_done?: number[] }>(e.details, {}).criteria_done ?? [] : [];
  return t.acceptance_criteria.map((c, i) => ({ ...c, done: c.done || met.includes(i) }));
}

export function recordReview(
  s: Studio,
  projectId: string,
  id: string,
  input: { verdict: "approved" | "changes_requested" | "requested"; notes: string; files?: string[]; fingerprints?: Record<string, string>; criteria_done?: number[] },
  a: Actx,
): Task {
  const t = getTask(s, projectId, id);
  // Independent review is enforced here, not just asked for: an agent can't approve (or reject)
  // a task assigned to itself. The user can always review.
  if (isAgent(a) && input.verdict !== "requested" && t.assigned_agent === a.actor)
    throw forbidden("You can't review your own task. Ask the other agent to review it (agent_request_review).");
  addEvent(s, t, "review", a, input);
  let autoCompleted = false;
  if (input.verdict === "requested" && OPEN.includes(t.status)) {
    s.db.run("UPDATE tasks SET status='under_review', updated_at=? WHERE id=?", now(), id);
  } else if (input.verdict !== "requested") {
    // Review finished: the task leaves "Under review". Approved → back to work so it can be
    // completed (or tested); changes requested → back to work to make the changes.
    if (t.status === "under_review") {
      s.db.run("UPDATE tasks SET status='in_progress', updated_at=? WHERE id=?", now(), id);
      addEvent(s, t, "status", a, { from: "under_review", to: "in_progress", reason: `review ${input.verdict}` });
    } else if (input.verdict === "changes_requested" && t.status === "completed") {
      // A task finished before its review came back, and the reviewer found a problem:
      // reopen it so it can't sit in Completed with open review feedback. Its agent claims it again.
      s.db.run(
        "UPDATE tasks SET status='in_progress', completed_at=NULL, completion_override=0, owner_session_id=NULL, updated_at=? WHERE id=?",
        now(),
        id,
      );
      addEvent(s, t, "reopened", a, { from: "completed", to: "in_progress", reason: "review changes_requested" });
    }
    // Approved, and every acceptance criterion is already ticked: nothing left to do, so finish it
    // now instead of waiting for the author to come back just to press "complete".
    // What the author said was met when asking counts once a reviewer agrees with it.
    const claimed = input.verdict === "approved" ? claimedCriteria(s, t) : t.acceptance_criteria;
    if (input.verdict === "approved" && t.status !== "completed" && OPEN.includes(t.status) && criteriaMet({ ...t, acceptance_criteria: claimed })) {
      const t2 = now();
      s.db.run("UPDATE tasks SET acceptance_criteria=? WHERE id=?", JSON.stringify(claimed), id);
      s.db.run(
        "UPDATE tasks SET status='completed', progress_pct=100, completed_at=?, updated_at=?, owner_session_id=NULL WHERE id=?",
        t2,
        t2,
        id,
      );
      releaseTaskLocks(s, t, t.owner_session_id);
      addEvent(s, t, "completed", a, { summary: "Completed automatically: review approved and all acceptance criteria were met." });
      s.notify(projectId, "task_completed", `Task completed: ${t.title}`, `Approved by ${a.actor}; all criteria met.`, "success");
      autoCompleted = true;
    }
    if (input.verdict === "approved" && isAgent(a)) completeReviewTasks(s, projectId, [t.id], a.actor);
    // (Finished by this approval: "Task completed" already said so.)
    if (!autoCompleted) s.notify(projectId, "review_completed", `Review ${input.verdict.replace("_", " ")}: ${t.title}`, input.notes, input.verdict === "approved" ? "success" : "warning");
  }
  s.log(a, projectId, "task.review", { type: "task", id }, { verdict: input.verdict });
  if (input.verdict !== "requested") learnFromReview(s, projectId, getTask(s, projectId, id), input.verdict, input.notes, a.actor);
  s.emit({ topic: "tasks", project_id: projectId });
  if (autoCompleted) {
    applyCompletionNotes(s, projectId, id);
    notifyUnblocked(s, projectId, id);
  }
  return getTask(s, projectId, id);
}

export function deleteTask(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (isAgent(a)) throw forbidden("Agents cannot delete tasks; cancel them instead");
  const t = getTask(s, projectId, id);
  const removed = s.db.tx(() => {
    // A pending handoff of a deleted task has nothing left to hand over; accepted ones stay as history.
    const r = s.db.run("DELETE FROM handoffs WHERE project_id = ? AND task_id = ? AND status = 'pending'", projectId, id);
    s.db.run("DELETE FROM tasks WHERE id = ? AND project_id = ?", id, projectId);
    return Number(r.changes);
  });
  s.log(a, projectId, "task.delete", { type: "task", id }, { title: t.title, pending_handoffs_removed: removed });
  s.emit({ topic: "tasks", project_id: projectId });
  if (removed) s.emit({ topic: "handoffs", project_id: projectId });
}

/**
 * The queue as agents get it: enough to choose from, with the full text only for the first item
 * (task_get and task_claim give the rest when it's needed).
 */
export function agentQueue(s: Studio, projectId: string, agent: AgentId, sessionId: string | null = null) {
  let noted = false;
  return taskQueue(s, projectId, agent, sessionId).map((t: any, i) => {
    const review = t.kind === "review";
    const note = review && noted ? undefined : t.note; // the review-task explanation once is enough
    if (review) noted = true;
    return {
      id: t.id,
      title: t.title,
      step: t.step,
      ready: t.ready,
      status: t.status,
      priority: t.priority,
      assigned_agent: t.assigned_agent,
      ...(review ? { kind: "review", review_of: t.review_of } : {}),
      ...(t.handed_off_from ? { handed_off_from: t.handed_off_from } : {}),
      ...(t.skill_area ? { skill_area: t.skill_area } : {}),
      ...(!t.ready && t.depends_on.length ? { depends_on: t.depends_on } : {}),
      ...(i === 0 ? { description: t.description, progress: t.progress, acceptance_criteria: t.acceptance_criteria, related_files: t.related_files } : {}),
      ...(note ? { note } : {}),
    };
  });
}

/** Drops a task (you cancelled its plan): nobody owns it any more and its files are unlocked. */
export function cancelTask(s: Studio, projectId: string, id: string, why: string, a: Actx = USER): Task {
  if (isAgent(a)) throw forbidden("Only the user cancels a plan's tasks");
  const t = getTask(s, projectId, id);
  if (!OPEN.includes(t.status)) return t;
  s.db.tx(() => {
    releaseTaskLocks(s, t, t.owner_session_id);
    s.db.run("UPDATE tasks SET status='cancelled', owner_session_id=NULL, updated_at=? WHERE id=? AND project_id=?", now(), id, projectId);
    s.db.run("UPDATE sessions SET current_task_id = NULL WHERE project_id = ? AND current_task_id = ?", projectId, id);
    addEvent(s, t, "status", a, { from: t.status, to: "cancelled", reason: why });
  });
  s.log(a, projectId, "task.cancel", { type: "task", id }, { why });
  s.emit({ topic: "tasks", project_id: projectId });
  s.emit({ topic: "locks", project_id: projectId });
  return getTask(s, projectId, id);
}

/** The files named in a task's latest review request. */
export function reviewFiles(s: Studio, taskId: string): string[] {
  const e = s.db.get<{ details: string }>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review' AND json_extract(details, '$.verdict') = 'requested' ORDER BY rowid DESC LIMIT 1", taskId);
  return e ? json<{ files?: string[] }>(e.details, {}).files ?? [] : [];
}

/** Every file a task touched: those listed on it, named in its review request, or locked while working on it. */
export function taskFiles(s: Studio, t: Task): string[] {
  const locked = s.db
    .all<{ f: string | null }>("SELECT json_extract(details, '$.path') AS f FROM activity_logs WHERE project_id = ? AND action = 'lock.acquire' AND json_extract(details, '$.task_id') = ? ORDER BY created_at, rowid", t.project_id, t.id)
    .map((x) => x.f)
    .filter((f): f is string => !!f && !/(^|\/)\.brimtail-temp(\/|$)/i.test(f));
  const seen = new Map<string, string>();
  for (const f of [...t.related_files, ...reviewFiles(s, t.id), ...locked]) {
    const key = f.replace(/\\/g, "/").toLowerCase();
    if (!seen.has(key)) seen.set(key, f);
  }
  return [...seen.values()];
}

/**
 * Your work, in the order to do it, so nobody ever waits:
 *   1. the task you're in the middle of (finish it, or get it to a clean stopping point);
 *   2. reviews waiting for you (oldest first): review tasks, and the other agent's work sent to you;
 *   3. your next tasks (ready ones first; tasks the other agent handed you come after your own).
 * Each item says which step it is ("step"). Waiting on review never blocks you: move on to step 3.
 */
export function taskQueue(s: Studio, projectId: string, agent: AgentId, sessionId: string | null = null) {
  const doneOrSkipped = (id: string) => ["completed", "cancelled"].includes(s.db.get<any>("SELECT status FROM tasks WHERE id = ?", id)?.status);
  const mine = listTasks(s, projectId, { openOnly: true }).filter((t) => (t.assigned_agent === agent || t.assigned_agent === null) && t.status !== "blocked");
  const current = mine.filter((t) => t.kind !== "review" && STARTED.includes(t.status));
  // Reviews for me: my review tasks whose work is waiting, and the other agent's tasks under review.
  const reviewTasks = mine.filter((t) => t.kind === "review");
  const reviewedIds = new Set(reviewTasks.map((t) => t.review_of));
  const theirs = listTasks(s, projectId, { openOnly: true }).filter(
    (t) => t.kind !== "review" && t.status === "under_review" && t.assigned_agent && t.assigned_agent !== agent && !reviewedIds.has(t.id),
  );
  const next = mine.filter((t) => t.kind !== "review" && !STARTED.includes(t.status) && t.status !== "under_review");
  const look = (t: Task) => waitingForLook(s, projectId, t.depends_on);
  const ready = (t: Task) => t.depends_on.every(doneOrSkipped) && !look(t);
  const byAge = (x: Task, y: Task) => x.updated_at.localeCompare(y.updated_at);
  const note = (t: Task) =>
    t.kind === "review"
      ? { note: REVIEW_TASK_NOTE }
      : t.handed_off_from
      ? { note: `Handed over by ${t.handed_off_from}: finish your own tasks first, then this one. Check all of it, then ask ${t.handed_off_from} to review it (checked_whole): two yeses pass it.` }
      : {};
  // Without what workers are doing for this agent (and for a worker: only its one job).
  return queueFor(s, projectId, agent, sessionId, [
    ...current.map((t) => ({ ...t, ready: true, step: "1_finish_current", ...note(t) })),
    ...[...reviewTasks.filter((t) => !t.review_of || s.db.get<any>("SELECT status FROM tasks WHERE id = ?", t.review_of)?.status === "under_review"), ...theirs]
      .sort(byAge)
      .map((t) => ({ ...t, ready: true, step: "2_review", ...(t.kind === "review" ? note(t) : { note: `${t.assigned_agent} asked for your review: review it with agent_submit_review.` }) })),
    ...next
      .map((t) => ({ ...t, ready: ready(t), step: "3_next", ...note(t), ...(look(t) ? { note: `Waits for the user's answer to "${look(t)}".` } : {}) }))
      // Ready first; your own work before tasks handed over to you.
      .sort((x, y) => Number(!x.ready) - Number(!y.ready) || Number(!!x.handed_off_from) - Number(!!y.handed_off_from)),
    // Review tasks whose work isn't ready for review yet: listed last, for information.
    ...reviewTasks
      .filter((t) => t.review_of && s.db.get<any>("SELECT status FROM tasks WHERE id = ?", t.review_of)?.status !== "under_review")
      .map((t) => ({ ...t, ready: false, step: "later_review", ...note(t) })),
  ]);
}
