// Undoing half-done work: when you cancel a plan while an agent is in the middle of a task, Brimtail asks
// whether to keep or undo what it had already changed, and undoes it itself (no agent run needed).
// The files are copied when an agent starts a task (Time Machine), and only files that agent had
// locked, or that the task names, are ever put back, so nobody else's work is touched.
import fs from "node:fs";
import type { AgentId } from "@brimtail/shared-types";
import { json } from "../db.js";
import { conflict } from "../errors.js";
import { SYSTEM, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { normalizeLockPath } from "./locks.js";
import { compareSnapshots, createSnapshot, getTmSettings, restoreSnapshot } from "./snapshots.js";
import { addEvent, getTask } from "./tasks.js";
import { createDecision } from "./team.js";
import { nameOf } from "./workers.js";

const NAME: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** A task that was being worked on when its plan was cancelled. */
export interface CancelledWork {
  task_id: string;
  agent: AgentId;
  /** Started by Brimtail (managed mode), so Brimtail can stop it. */
  managed: boolean;
  started: boolean;
  /** Files the agent held or the task names (as lock paths). */
  files: string[];
  snapshot: string | null;
}

const lockPath = (f: string) => {
  try {
    return normalizeLockPath(f);
  } catch {
    return "";
  }
};

/** A copy of the project's files just before an agent starts a task. Never throws. */
export function snapshotBeforeTask(s: Studio, projectId: string, taskId: string, agent: AgentId, sessionId: string | null = null) {
  try {
    const p = getProject(s, projectId);
    if (!p.root_path || !fs.existsSync(p.root_path) || !getTmSettings(s, projectId).auto_on_checkpoint) return;
    const t = getTask(s, projectId, taskId);
    const snap = createSnapshot(s, projectId, { kind: "auto", label: `Before ${nameOf(s, sessionId, agent)} started "${t.title}"`.slice(0, 200) }, SYSTEM);
    addEvent(s, t, "start_snapshot", SYSTEM, { snapshot: snap.id });
  } catch (e) {
    console.error("[core] snapshot before a task failed:", e);
  }
}

/** The plan's unfinished tasks, and what each agent was holding. Call it before cancelling (that frees the locks). */
export function planWork(s: Studio, projectId: string, planId: string): CancelledWork[] {
  const ids = json<string[]>(s.db.get<{ created_task_ids: string }>("SELECT created_task_ids FROM plans WHERE id = ? AND project_id = ?", planId, projectId)?.created_task_ids ?? "[]", []);
  const out: CancelledWork[] = [];
  for (const id of ids) {
    const row = s.db.get<any>("SELECT id, status, assigned_agent, owner_session_id FROM tasks WHERE id = ? AND project_id = ? AND status NOT IN ('completed','cancelled','failed')", id, projectId);
    if (!row?.assigned_agent) continue;
    const t = getTask(s, projectId, id);
    const held = row.owner_session_id ? s.db.all<{ path: string }>("SELECT path FROM file_locks WHERE project_id = ? AND session_id = ?", projectId, row.owner_session_id).map((l) => l.path) : [];
    const snap = json<{ snapshot?: string }>(s.db.get<{ details: string }>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'start_snapshot' ORDER BY rowid DESC LIMIT 1", id)?.details ?? "{}", {}).snapshot ?? null;
    out.push({
      task_id: id,
      agent: row.assigned_agent,
      managed: !!s.db.get("SELECT 1 FROM sessions WHERE id = ? AND managed = 1", row.owner_session_id ?? ""),
      started: !!row.owner_session_id,
      files: [...new Set([...held, ...t.related_files].map(lockPath).filter(Boolean))],
      snapshot: snap && s.db.get("SELECT 1 FROM snapshots WHERE id = ? AND project_id = ?", snap, projectId) ? snap : null,
    });
  }
  return out;
}

/** Asks you to keep or undo what a cancelled task had already changed (nothing changed: no question). */
export function askUndo(s: Studio, projectId: string, w: CancelledWork) {
  if (!w.started || !w.snapshot || !w.files.length) return null;
  const mine = (f: string) => w.files.includes(lockPath(f));
  const c = compareSnapshots(s, projectId, w.snapshot, "current");
  const restore = [...c.modified, ...c.removed].filter(mine);
  const added = c.added.filter(mine);
  if (!restore.length && !added.length) return null;
  const t = getTask(s, projectId, w.task_id);
  addEvent(s, t, "undo_point", SYSTEM, { snapshot: w.snapshot, restore, added });
  return createDecision(
    s,
    projectId,
    {
      kind: "other",
      title: `Keep or undo the half-done "${t.title}"?`,
      question: `You cancelled the plan while ${NAME[w.agent]} was working on this, and it had already changed ${restore.length + added.length} file(s). Keep those changes or undo them?`,
      context: [restore.length ? `Changed: ${restore.join(", ")}` : "", added.length ? `New: ${added.join(", ")}` : ""].filter(Boolean).join("\n"),
      options: [
        { label: "Undo it", description: "Brimtail puts these files back how they were before this task. You can bring the changes back in Time Machine." },
        { label: "Keep it", description: "The files stay as they are now, even if the work is only half done." },
      ],
      ref_type: "task_undo",
      ref_id: t.id,
    },
    SYSTEM,
  );
}

/** Your answer: puts the files back (or leaves them), and what to tell the agent. */
export function answerUndo(s: Studio, projectId: string, taskId: string, undo: boolean, a: Actx): { agent: AgentId; said: string } {
  const t = getTask(s, projectId, taskId);
  const agent = t.assigned_agent as AgentId;
  if (!undo) return { agent, said: `The user keeps the changes already made for the cancelled task "${t.title}". Leave them as they are.` };
  const p = json<{ snapshot?: string; restore?: string[]; added?: string[] }>(s.db.get<{ details: string }>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'undo_point' ORDER BY rowid DESC LIMIT 1", taskId)?.details ?? "{}", {});
  if (!p.snapshot || !s.db.get("SELECT 1 FROM snapshots WHERE id = ? AND project_id = ?", p.snapshot, projectId))
    throw conflict("The copy from before this task is gone, so Brimtail can't undo it. Pick Something else and ask the agent to undo it.");
  const r = restoreSnapshot(s, projectId, p.snapshot, { files: p.restore ?? [], remove: p.added ?? [] }, a);
  if (r.skipped.length) s.notify(projectId, "approval_required", "Some files weren't undone", r.skipped.map((x) => `${x.path}: ${x.reason}`).join("; ").slice(0, 400), "warning");
  return {
    agent,
    said: `The user undid the cancelled task "${t.title}": Brimtail put these files back how they were before it: ${[...r.restored, ...r.removed.map((f) => `${f} (removed)`)].join(", ") || "none"}.${r.skipped.length ? ` Not undone: ${r.skipped.map((x) => `${x.path} (${x.reason})`).join(", ")}.` : ""} Read them again before editing them.`,
  };
}
