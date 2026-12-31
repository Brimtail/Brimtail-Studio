import fs from "node:fs";
import path from "node:path";
import type { AgentId, Checkpoint, Handoff, HandoffPackage, HandoffValidation } from "@brimtail/shared-types";
import { AGENT_IDS } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { findSecret } from "../secrets.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { STARTED, getTask, handOffTask, listTasks, taskFiles } from "./tasks.js";
import { listMemories } from "./memories.js";
import { sendMessage } from "./messages.js";
import { snapshotForCheckpoint } from "./snapshots.js";

// ---------------- Checkpoints ----------------

const rowToCheckpoint = (r: any): Checkpoint => ({ ...r, state: json(r.state, {}) });

export function saveCheckpoint(
  s: Studio,
  projectId: string,
  input: { task_id?: string | null; summary: string; git_ref?: string | null; state?: Record<string, unknown> },
  a: Actx = USER,
): Checkpoint {
  getProject(s, projectId);
  if (input.task_id) getTask(s, projectId, input.task_id);
  if (!input.summary?.trim()) throw invalid("Checkpoint summary is required");
  if (input.git_ref && !/^[0-9a-zA-Z._\/-]{1,200}$/.test(input.git_ref)) throw invalid("git_ref must be a commit hash or ref name");
  const secret = findSecret(s, input.summary, JSON.stringify(input.state ?? {}));
  if (secret) throw invalid(`Rejected: checkpoint looks like it contains a ${secret}`);
  const id = newId("chk");
  s.db.run(
    "INSERT INTO checkpoints (id, project_id, task_id, session_id, agent, summary, git_ref, state, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    id,
    projectId,
    input.task_id ?? null,
    a.sessionId,
    a.actor,
    input.summary.trim(),
    input.git_ref ?? null,
    JSON.stringify(input.state ?? {}),
    now(),
  );
  s.log(a, projectId, "checkpoint.save", { type: "checkpoint", id }, { task: input.task_id ?? null, git_ref: input.git_ref ?? null });
  s.emit({ topic: "handoffs", project_id: projectId });
  // Time Machine: a file snapshot goes with every checkpoint (after this call returns, so agents aren't kept waiting).
  setImmediate(() => snapshotForCheckpoint(s, projectId, id, input.summary.trim(), a));
  return rowToCheckpoint(s.db.get("SELECT * FROM checkpoints WHERE id = ?", id));
}

export function listCheckpoints(s: Studio, projectId: string, taskId?: string): Checkpoint[] {
  return (
    taskId
      ? s.db.all("SELECT * FROM checkpoints WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC", projectId, taskId)
      : s.db.all("SELECT * FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC LIMIT 200", projectId)
  ).map(rowToCheckpoint);
}

// ---------------- Handoffs ----------------

function rowToHandoff(s: Studio, r: any): Handoff {
  const h = { ...r, package: json(r.package, {} as HandoffPackage), validation: json(r.validation, null), resumed_at: r.resumed_at ?? null } as Handoff;
  h.stages = handoffStages(s, h);
  return h;
}

/** The handoff's steps: Requested, Checkpoint created, Context packaged, Validated, Responsibility transferred, Work resumed. */
function handoffStages(s: Studio, h: Handoff): Handoff["stages"] {
  const cp = h.checkpoint_id ? s.db.get<{ created_at: string }>("SELECT created_at FROM checkpoints WHERE id = ?", h.checkpoint_id) : undefined;
  const moved = s.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND handed_off_from = ? AND assigned_agent = ?", h.project_id, h.from_agent, h.to_agent)?.n ?? 0;
  const accepted = h.status === "accepted";
  const v = h.validation;
  return [
    { name: "Handoff requested", done: true, at: h.created_at, detail: h.reason },
    { name: "Checkpoint created", done: !!cp, at: cp?.created_at ?? null },
    { name: "Context packaged", done: true, at: h.created_at, detail: `${h.package.modified_files?.length ?? 0} files, ${h.package.known_bugs?.length ?? 0} open bugs, ${h.package.required_reviews?.length ?? 0} reviews waiting` },
    {
      name: "Receiving agent validated it",
      done: accepted,
      at: accepted ? h.accepted_at : null,
      detail: v ? `${v.files_checked.length} files checked${v.missing_files.length ? `, ${v.missing_files.length} missing` : ""}; tests: ${v.tests.slice(0, 120)}` : h.status === "pending" ? "Waiting for the receiving agent" : h.status,
    },
    { name: "Responsibility transferred", done: accepted, at: accepted ? h.accepted_at : null, detail: `${moved} started task(s) now with ${h.to_agent}` },
    { name: "Work resumed", done: !!h.resumed_at, at: h.resumed_at, detail: v?.next_action },
  ];
}

/** The receiving agent started on the work (claimed a task or reported it's working). */
export function markHandoffResumed(s: Studio, projectId: string, agent: AgentId) {
  const r = s.db.run("UPDATE handoffs SET resumed_at = ? WHERE project_id = ? AND to_agent = ? AND status = 'accepted' AND resumed_at IS NULL", now(), projectId, agent);
  if ((r as any)?.changes) s.emit({ topic: "handoffs", project_id: projectId });
}

export function getHandoff(s: Studio, projectId: string, id: string): Handoff {
  const r = s.db.get("SELECT * FROM handoffs WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Handoff");
  return rowToHandoff(s, r);
}

export function listHandoffs(s: Studio, projectId: string, f: { status?: string; to_agent?: string } = {}): Handoff[] {
  const where = ["project_id = ?"];
  const params: string[] = [projectId];
  if (f.status) where.push("status = ?"), params.push(f.status);
  if (f.to_agent) where.push("to_agent = ?"), params.push(f.to_agent);
  return s.db.all(`SELECT * FROM handoffs WHERE ${where.join(" AND ")} ORDER BY created_at DESC`, ...params).map((r) => rowToHandoff(s, r));
}

/** Builds the handoff package from real stored project state; the agent only adds its own notes. */
export function buildPackage(
  s: Studio,
  projectId: string,
  taskId: string | null,
  notes: { completed_work?: string; unfinished_work?: string; modified_files?: string[]; blockers?: string[]; next_steps?: string[]; git_ref?: string | null },
): HandoffPackage {
  const p = getProject(s, projectId);
  const task = taskId ? getTask(s, projectId, taskId) : null;
  const mems = listMemories(s, projectId, { limit: 1000 });
  const relevant = mems
    .filter((m) => m.pinned || (task && task.related_memories.includes(m.id)) || ["requirement", "architecture_decision", "coding_convention", "progress"].includes(m.category))
    .slice(0, 40);
  const latestCheckpoint = s.db.get<any>(
    "SELECT git_ref FROM checkpoints WHERE project_id = ? AND (task_id = ? OR ? IS NULL) AND git_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    projectId,
    taskId,
    taskId,
  );
  const plan = s.db.get<{ objective: string; title: string }>("SELECT objective, title FROM plans WHERE project_id = ? AND status = 'agreed' ORDER BY updated_at DESC LIMIT 1", projectId);
  const reviews = s.db
    .all<{ id: string; title: string; assigned_agent: AgentId | null }>("SELECT id, title, assigned_agent FROM tasks WHERE project_id = ? AND status = 'under_review' ORDER BY updated_at", projectId)
    .map((t) => ({ id: t.id, title: t.title, reviewer: (t.assigned_agent === "claude" ? "codex" : t.assigned_agent === "codex" ? "claude" : "user") as AgentId | "user" }));
  const nextSteps = notes.next_steps ?? [];
  return {
    project: { id: p.id, name: p.name, requirements: p.requirements, progress: p.progress },
    objective: plan ? `${plan.title}: ${plan.objective}`.trim() : (p.requirements || "").split("\n")[0].slice(0, 500),
    required_reviews: reviews,
    recommended_next_action:
      nextSteps[0] ??
      (reviews.length ? `Review "${reviews[0].title}" (${reviews[0].id})` : task ? `Continue "${task.title}" after your own started tasks` : "Read the package, then check task_get_queue"),
    task,
    completed_work: notes.completed_work ?? task?.progress ?? "",
    unfinished_work: notes.unfinished_work ?? (task ? task.acceptance_criteria.filter((c) => !c.done).map((c) => `- ${c.text}`).join("\n") : ""),
    modified_files: notes.modified_files?.length ? notes.modified_files : task ? taskFiles(s, task) : [],
    relevant_memories: relevant.map((m) => ({ id: m.id, title: m.title, category: m.category, verification: m.verification })),
    // Only bugs that are still open: not marked outdated, and not linked to a bug-fix memory.
    known_bugs: mems
      .filter((m) => m.category === "known_bug" && m.verification !== "outdated")
      .filter((m) => !m.related_ids.some((rid) => mems.find((x) => x.id === rid)?.category === "bug_fix"))
      .map((m) => ({ id: m.id, title: m.title })),
    testing_results: mems.filter((m) => m.category === "testing_result").slice(0, 20).map((m) => ({ id: m.id, title: m.title })),
    blockers: notes.blockers ?? [],
    next_steps: notes.next_steps ?? [],
    git_ref: notes.git_ref ?? latestCheckpoint?.git_ref ?? null,
  };
}

/** Ends with one full stop, also when the agent already typed one. */
const sentence = (text: string) => (/[!?…]$/.test(text) ? text : `${text.replace(/[.\s]+$/, "")}.`);

export function createHandoff(
  s: Studio,
  projectId: string,
  input: {
    task_id?: string | null;
    from_agent: AgentId;
    to_agent: AgentId;
    reason: string;
    completed_work?: string;
    unfinished_work?: string;
    modified_files?: string[];
    blockers?: string[];
    next_steps?: string[];
    git_ref?: string | null;
  },
  a: Actx = USER,
): Handoff {
  if (!AGENT_IDS.includes(input.to_agent) || !AGENT_IDS.includes(input.from_agent)) throw invalid("Unknown agent");
  if (input.to_agent === input.from_agent) throw invalid("A handoff must go to the other agent");
  const secret = findSecret(s, input.reason, input.completed_work, input.unfinished_work, ...(input.next_steps ?? []));
  if (secret) throw invalid(`Rejected: handoff looks like it contains a ${secret}`);
  const pkg = buildPackage(s, projectId, input.task_id ?? null, input);
  const id = newId("hnd");
  s.db.tx(() => {
    const cp = saveCheckpoint(
      s,
      projectId,
      { task_id: input.task_id ?? null, summary: `Handoff checkpoint: ${input.reason || "handoff"}`, git_ref: pkg.git_ref, state: { handoff: id } },
      a,
    );
    s.db.run(
      "INSERT INTO handoffs (id, project_id, task_id, from_agent, from_session_id, to_agent, reason, package, checkpoint_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      id,
      projectId,
      input.task_id ?? null,
      input.from_agent,
      a.sessionId,
      input.to_agent,
      input.reason ?? "",
      JSON.stringify(pkg),
      cp.id,
      now(),
    );
  });
  // The task named in a handoff moves to the other agent, started or not. (One it had started
  // remembers who started it, and that agent reviews it.)
  if (input.task_id) {
    const t = getTask(s, projectId, input.task_id);
    if (t.kind !== "review" && t.assigned_agent === input.from_agent && [...STARTED, "backlog", "planned", "assigned"].includes(t.status)) handOffTask(s, projectId, t.id, input.to_agent, input.reason || "handoff", a);
  }
  sendMessage(
    s,
    projectId,
    {
      recipient: input.to_agent,
      kind: "handoff_request",
      body: `Handoff ${id} from ${input.from_agent}: ${sentence(input.reason?.trim() || "(no reason given)")} Review it with handoff_get_context before continuing.`,
      metadata: { handoff_id: id, task_id: input.task_id ?? null },
      thread_of: input.from_agent, // post it where the handing-off agent is working, not in General
    },
    { actor: "system", sessionId: null },
  );
  s.log(a, projectId, "handoff.create", { type: "handoff", id }, { to: input.to_agent, task: input.task_id ?? null });
  s.notify(projectId, "handoff_created", `Handoff created: ${input.from_agent} → ${input.to_agent}`, input.reason, "info");
  s.emit({ topic: "handoffs", project_id: projectId });
  s.emit({ topic: "tasks", project_id: projectId });
  return getHandoff(s, projectId, id);
}

/**
 * The receiving agent validates the package before taking responsibility: review notes, what it
 * ran or read to check the tests, and what it will do first. Brimtail itself checks that the package's
 * files exist in the project folder; missing ones are recorded and the other agent is told.
 */
export function acceptHandoff(
  s: Studio,
  projectId: string,
  id: string,
  input: { review_notes: string; agent: AgentId; files_checked?: string[]; tests?: string; next_action?: string; concerns?: string[] },
  a: Actx,
): Handoff {
  const h = getHandoff(s, projectId, id);
  if (h.status !== "pending") throw conflict(`Handoff is ${h.status}`);
  if (h.to_agent !== input.agent) throw conflict(`This handoff is addressed to ${h.to_agent}`);
  if (!input.review_notes || input.review_notes.trim().length < 10)
    throw invalid("Summarize your review of the handoff in review_notes (at least 10 characters) before accepting");
  const strict = a.actor !== "user";
  if (strict && (!input.tests || input.tests.trim().length < 5))
    throw invalid("Say which tests you ran or read and what they showed (tests), or why none apply, before accepting");
  if (strict && (!input.next_action || input.next_action.trim().length < 5)) throw invalid("Say what you'll do first (next_action) before accepting");
  const root = getProject(s, projectId).root_path;
  const missing = root
    ? (h.package.modified_files ?? []).filter((f) => {
        const full = path.resolve(root, f);
        const inside = full === path.resolve(root) || full.startsWith(path.resolve(root) + path.sep);
        return !inside || !fs.existsSync(full);
      })
    : [];
  const validation: HandoffValidation = {
    files_checked: [...new Set(input.files_checked ?? [])].slice(0, 100),
    missing_files: missing,
    tests: (input.tests ?? "").trim(),
    next_action: (input.next_action ?? "").trim(),
    concerns: (input.concerns ?? []).map((c) => c.trim()).filter(Boolean).slice(0, 20),
  };
  s.db.run(
    "UPDATE handoffs SET status='accepted', review_notes=?, accepted_by_session_id=?, accepted_at=?, validation=? WHERE id=?",
    input.review_notes.trim(),
    a.sessionId,
    now(),
    JSON.stringify(validation),
    id,
  );
  if (missing.length || validation.concerns.length) {
    const parts = [
      missing.length ? `these files from the package aren't in the project folder: ${missing.join(", ")}` : "",
      validation.concerns.length ? `questions: ${validation.concerns.join(" | ")}` : "",
    ].filter(Boolean);
    sendMessage(
      s,
      projectId,
      { recipient: h.from_agent, kind: "handoff_request", body: `Handoff ${id} was accepted, but ${parts.join("; ")}. Please answer when you're back.`, metadata: { handoff_id: id, no_wake: true }, thread_of: h.to_agent },
      { actor: "system", sessionId: null },
    );
  }
  s.log(a, projectId, "handoff.accept", { type: "handoff", id });
  s.notify(projectId, "handoff_accepted", `Handoff accepted by ${input.agent}`, input.review_notes.slice(0, 200), "success");
  s.emit({ topic: "handoffs", project_id: projectId });
  return getHandoff(s, projectId, id);
}

export function setHandoffStatus(s: Studio, projectId: string, id: string, status: "rejected" | "cancelled", a: Actx = USER): Handoff {
  const h = getHandoff(s, projectId, id);
  if (h.status !== "pending") throw conflict(`Handoff is ${h.status}`);
  s.db.run("UPDATE handoffs SET status=? WHERE id=?", status, id);
  s.log(a, projectId, `handoff.${status}`, { type: "handoff", id });
  s.emit({ topic: "handoffs", project_id: projectId });
  return getHandoff(s, projectId, id);
}

/** User-only: permanently delete a handoff. */
export function deleteHandoff(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete handoffs");
  getHandoff(s, projectId, id);
  s.db.run("DELETE FROM handoffs WHERE id = ? AND project_id = ?", id, projectId);
  s.log(a, projectId, "handoff.delete", { type: "handoff", id });
  s.emit({ topic: "handoffs", project_id: projectId });
}

/** User-only: permanently delete a checkpoint (handoffs that used it keep working, just without it). */
export function deleteCheckpoint(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete checkpoints");
  if (!s.db.get("SELECT 1 FROM checkpoints WHERE id = ? AND project_id = ?", id, projectId)) throw notFound("Checkpoint");
  s.db.run("DELETE FROM checkpoints WHERE id = ? AND project_id = ?", id, projectId);
  s.log(a, projectId, "checkpoint.delete", { type: "checkpoint", id });
  s.emit({ topic: "handoffs", project_id: projectId });
}

/** Context a fresh session needs to recover progress. */
export function projectContext(s: Studio, projectId: string) {
  const p = getProject(s, projectId);
  const open = listTasks(s, projectId, { openOnly: true });
  const lastHandoff = listHandoffs(s, projectId)[0] ?? null;
  const lastCheckpoint = listCheckpoints(s, projectId)[0] ?? null;
  const pinned = listMemories(s, projectId, { pinnedOnly: true, limit: 50 });
  const decisions = listMemories(s, projectId, { category: "architecture_decision", limit: 50 });
  const requirements = listMemories(s, projectId, { category: "requirement", limit: 50 });
  const recent = listMemories(s, projectId, { limit: 500 })
    .filter((m) => !m.pinned && m.category !== "architecture_decision" && m.category !== "requirement") // (listed on their own already)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 10);
  const brief = (m: (typeof recent)[number]) => ({ id: m.id, title: m.title, category: m.category, verification: m.verification, review_status: m.review_status });
  const total = s.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE project_id = ? AND archived = 0 AND review_status <> 'rejected'", projectId)?.n ?? 0;
  return {
    project: { id: p.id, name: p.name, description: p.description, requirements: p.requirements, progress: p.progress, root_path: p.root_path },
    open_tasks: open.map((t) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, assigned_agent: t.assigned_agent, progress_pct: t.progress_pct })),
    // Full text for requirements: they define the project, so a new session needs them verbatim.
    requirement_memories: requirements.map((m) => ({ ...brief(m), content: m.content })),
    pinned_memories: pinned.map(brief),
    decisions: decisions.map(brief),
    recent_memories: recent.map(brief),
    memory_count: total,
    hint: total > recent.length ? "More memories exist: use memory_search or memory_get for details." : "Use memory_get for full content.",
    last_handoff: lastHandoff && { id: lastHandoff.id, from: lastHandoff.from_agent, to: lastHandoff.to_agent, status: lastHandoff.status, reason: lastHandoff.reason, created_at: lastHandoff.created_at },
    last_checkpoint: lastCheckpoint && { id: lastCheckpoint.id, summary: lastCheckpoint.summary, git_ref: lastCheckpoint.git_ref, created_at: lastCheckpoint.created_at },
  };
}
