// Pause: you stop both agents cleanly (they finish the step they're on and save a checkpoint), change
// whatever you like (the handoff point, models, ...), then resume. Saved with the project, so it
// survives a restart. Also the notice an agent sees mid-run in its Brimtail tool replies.
import { thresholdsFor, type AgentId } from "@brimtail/shared-types";
import { now } from "../db.js";
import { StudioError } from "../errors.js";
import { USER, type Studio } from "../studio.js";
import { getProject, updateProject } from "./projects.js";
import { usageStatus } from "./usage.js";
import { workerName } from "./workers.js";

/** When you paused this project (null = not paused). */
export function pausedAt(s: Studio, projectId: string): string | null {
  try {
    return ((getProject(s, projectId).settings as any)?.paused_at as string) ?? null;
  } catch {
    return null;
  }
}

/** Why it's paused, when Brimtail paused it rather than you (e.g. "Brimtail was closed"). */
export function pausedReason(s: Studio, projectId: string): string | null {
  try {
    return ((getProject(s, projectId).settings as any)?.paused_reason as string) ?? null;
  } catch {
    return null;
  }
}

/**
 * When you pressed Emergency stop (null = not stopped). It stays set after the stop is lifted: that
 * button means something went wrong, so nothing continues by itself, not even after a restart, until
 * you send the agents a message (or start one yourself).
 */
export function stoppedAt(s: Studio, projectId: string): string | null {
  try {
    return ((getProject(s, projectId).settings as any)?.stopped_at as string) ?? null;
  } catch {
    return null;
  }
}

export function setStopped(s: Studio, projectId: string, on: boolean) {
  const settings = { ...((getProject(s, projectId).settings as any) ?? {}) };
  if (!on && !settings.stopped_at) return;
  if (on) settings.stopped_at = now();
  else delete settings.stopped_at;
  updateProject(s, projectId, { settings }, USER);
  s.log(USER, projectId, on ? "managed.stopped" : "managed.continue", null, {});
  s.emit({ topic: "managed", project_id: projectId });
  s.emit({ topic: "sessions", project_id: projectId });
}

export function setPaused(s: Studio, projectId: string, on: boolean, reason: string | null = null) {
  const p = getProject(s, projectId);
  const settings = { ...((p.settings as any) ?? {}) };
  if (on) {
    settings.paused_at = now();
    if (reason) settings.paused_reason = reason;
    else delete settings.paused_reason;
  } else {
    delete settings.paused_at;
    delete settings.paused_reason;
  }
  updateProject(s, projectId, { settings }, USER);
  s.log(USER, projectId, on ? "managed.pause" : "managed.resume", null, {});
  s.emit({ topic: "managed", project_id: projectId });
}

/**
 * What an agent must hear right now, in the middle of a run: you paused the project, or its usage
 * dropped under the handoff point since the run started. Null when there's nothing to say.
 */
export function agentNotice(s: Studio, projectId: string, agent: AgentId, sessionId: string | null = null): string | null {
  const worker = !!workerName(s, sessionId);
  const hand = "Finish only the step you're on, save where you are (task_update with progress, if you're doing a task), then stop. Brimtail gives your job back to your main AI.";
  if (pausedAt(s, projectId))
    return worker ? `The user paused the studio. ${hand}` : "The user paused the studio. Finish only the step you're on, save a checkpoint (checkpoint_save) saying exactly where you are and what's next, then stop and end your run. Don't start anything new.";
  const u = usageStatus(s, agent);
  if (u.level === "prepare_handoff" || u.level === "stop_new_tasks" || u.level === "limit_reached") {
    const at = thresholdsFor(s.getSettings(), agent).prepare_handoff;
    if (worker) return `The usage left is now under the handoff point (${u.percent_remaining ?? 0}%). ${hand}`;
    return `Your usage is now under your handoff point (${u.percent_remaining ?? 0}% left of your ${u.tightest ?? "tightest"} limit; handoff at ${at}%). Finish the step you're on, save a checkpoint, create a handoff (handoff_create) for each task you've started, and stop.`;
  }
  return null;
}

/** Calls that are the answer to a notice (or only report usage): no notice on their replies. */
export const NO_NOTICE = new Set(["checkpoint_save", "handoff_create", "usage_report", "usage_report_limit", "agent_report_activity"]);

/**
 * A refused call carries the same notice as an answered one: an agent that only gets refusals would
 * otherwise never hear that you paused, and keep trying.
 */
export function withNotice(s: Studio, ctx: { projectId: string; agentId: AgentId; sessionId: string }, tool: string, e: unknown): unknown {
  if (!(e instanceof StudioError) || e.code === "halted" || NO_NOTICE.has(tool)) return e;
  let notice: string | null = null;
  try {
    notice = agentNotice(s, ctx.projectId, ctx.agentId, ctx.sessionId);
  } catch {}
  return notice ? new StudioError(e.code, `${e.message}\n\nstudio_notice: ${notice}`, e.status) : e;
}

/**
 * Brimtail just started: every project with managed mode on starts paused, so nothing runs until you
 * press Resume (also after a crash or a forced close). Returns the projects it paused.
 */
export function pauseOnLaunch(s: Studio): string[] {
  const paused: string[] = [];
  for (const p of s.db.all<{ id: string; settings: string }>("SELECT id, settings FROM projects WHERE status = 'active'")) {
    let st: any = {};
    try {
      st = JSON.parse(p.settings || "{}");
    } catch {}
    if (!st?.managed?.enabled || st.paused_at) continue;
    setPaused(s, p.id, true, "Brimtail was closed");
    paused.push(p.id);
  }
  if (paused.length)
    s.notify(null, "approval_required", "Agents are paused", "Brimtail pauses the agents whenever it starts. Press Resume in Agent Chat when you want them to carry on.", "info");
  return paused;
}
