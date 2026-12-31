// Scheduled jobs (L8): things Brimtail does on a timetable for a project.
//   snapshot      a Time Machine snapshot
//   tests         the project's test command (Project Health)
//   audit         npm audit (Project Health)
//   backup        a backup of the whole studio database
//   agent_prompt  a message to an agent (it wakes only if managed mode is on for it)
// Only the user creates jobs. Nothing runs during an emergency stop. A job that is overdue when
// Brimtail starts runs once, not once per missed slot.
import type { AgentId, JobKind, ScheduledJob } from "@brimtail/shared-types";
import { AGENT_IDS, JOB_KINDS } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { forbidden, invalid, notFound } from "../errors.js";
import { SYSTEM, USER, type Actx, type Studio } from "../studio.js";
import { createBackup } from "../backup.js";
import { getProject } from "./projects.js";
import { stoppedAt } from "./pause.js";
import { createSnapshot } from "./snapshots.js";
import { runHealthCheck, type Runner } from "./health.js";
import { currentConversation, sendMessage } from "./messages.js";

const rowToJob = (r: any): ScheduledJob => ({ ...r, enabled: !!r.enabled, weekdays: json(r.weekdays, []) });

export function listJobs(s: Studio, projectId: string): ScheduledJob[] {
  getProject(s, projectId);
  return s.db.all<any>("SELECT * FROM scheduled_jobs WHERE project_id = ? ORDER BY created_at", projectId).map(rowToJob);
}

export function getJob(s: Studio, projectId: string, id: string): ScheduledJob {
  const r = s.db.get<any>("SELECT * FROM scheduled_jobs WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Scheduled job");
  return rowToJob(r);
}

/** The next time a job is due after `from` (local time for daily jobs). */
export function nextRun(job: Pick<ScheduledJob, "every_minutes" | "at_time" | "weekdays">, from: Date): Date {
  if (job.every_minutes) return new Date(from.getTime() + job.every_minutes * 60_000);
  const [h, m] = (job.at_time ?? "00:00").split(":").map(Number);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setHours(h, m);
  if (d <= from) d.setDate(d.getDate() + 1);
  for (let i = 0; i < 8 && job.weekdays.length && !job.weekdays.includes(d.getDay()); i++) d.setDate(d.getDate() + 1);
  return d;
}

type JobInput = Partial<Pick<ScheduledJob, "name" | "kind" | "every_minutes" | "at_time" | "weekdays" | "agent" | "prompt" | "enabled">>;

function validate(j: JobInput & { kind: JobKind }) {
  if (!j.name?.trim()) throw invalid("Give the job a name");
  if (!JOB_KINDS.includes(j.kind)) throw invalid("Unknown job kind");
  const every = j.every_minutes ?? null;
  const at = j.at_time ?? null;
  if (!!every === !!at) throw invalid("Choose either 'every N minutes' or 'daily at a time'");
  if (every !== null && (!Number.isInteger(every) || every < 15 || every > 10_080)) throw invalid("Every: 15 minutes to 7 days");
  if (at !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw invalid("Time must be HH:MM (24-hour)");
  if (!Array.isArray(j.weekdays ?? []) || (j.weekdays ?? []).some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw invalid("Weekdays are 0 (Sunday) to 6");
  if (j.kind === "agent_prompt") {
    if (!j.agent || !(AGENT_IDS as readonly string[]).includes(j.agent)) throw invalid("Choose which agent gets the message");
    if (!j.prompt?.trim()) throw invalid("Write the message the agent gets");
    if (j.prompt.length > 5000) throw invalid("The message is too long (max 5,000 characters)");
  }
}

export function createJob(s: Studio, projectId: string, input: JobInput & { kind: JobKind }, a: Actx = USER): ScheduledJob {
  if (a.actor !== "user") throw forbidden("Only the user can schedule jobs");
  getProject(s, projectId);
  validate(input);
  const t = now();
  const id = newId("job");
  const job = { every_minutes: input.every_minutes ?? null, at_time: input.at_time ?? null, weekdays: input.weekdays ?? [] };
  s.db.run(
    "INSERT INTO scheduled_jobs (id, project_id, name, kind, every_minutes, at_time, weekdays, agent, prompt, enabled, next_run_at, last_output, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id, projectId, input.name!.trim().slice(0, 200), input.kind, job.every_minutes, job.at_time, JSON.stringify(job.weekdays),
    input.kind === "agent_prompt" ? (input.agent ?? null) : null, input.kind === "agent_prompt" ? input.prompt!.trim() : "",
    input.enabled === false ? 0 : 1, nextRun(job, new Date()).toISOString(), "", t, t,
  );
  s.log(a, projectId, "job.create", { type: "job", id }, { kind: input.kind });
  s.emit({ topic: "jobs", project_id: projectId });
  return getJob(s, projectId, id);
}

export function updateJob(s: Studio, projectId: string, id: string, patch: JobInput, a: Actx = USER): ScheduledJob {
  if (a.actor !== "user") throw forbidden("Only the user can change scheduled jobs");
  const cur = getJob(s, projectId, id);
  const next = { ...cur, ...patch };
  // Switching schedule type: the other one is cleared.
  if (patch.every_minutes) next.at_time = null;
  if (patch.at_time) next.every_minutes = null;
  validate(next);
  const scheduleChanged = next.every_minutes !== cur.every_minutes || next.at_time !== cur.at_time || JSON.stringify(next.weekdays) !== JSON.stringify(cur.weekdays) || (next.enabled && !cur.enabled);
  s.db.run(
    "UPDATE scheduled_jobs SET name=?, every_minutes=?, at_time=?, weekdays=?, agent=?, prompt=?, enabled=?, next_run_at=?, updated_at=? WHERE id=?",
    next.name.trim(), next.every_minutes, next.at_time, JSON.stringify(next.weekdays), next.kind === "agent_prompt" ? next.agent : null,
    next.kind === "agent_prompt" ? next.prompt.trim() : "", next.enabled ? 1 : 0,
    scheduleChanged ? nextRun(next, new Date()).toISOString() : cur.next_run_at, now(), id,
  );
  s.log(a, projectId, "job.update", { type: "job", id }, { fields: Object.keys(patch) });
  s.emit({ topic: "jobs", project_id: projectId });
  return getJob(s, projectId, id);
}

export function deleteJob(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete scheduled jobs");
  getJob(s, projectId, id);
  s.db.run("DELETE FROM scheduled_jobs WHERE id = ?", id);
  s.log(a, projectId, "job.delete", { type: "job", id });
  s.emit({ topic: "jobs", project_id: projectId });
  return { ok: true };
}

const busy = new Set<string>();

/** Runs one job now and records the result. Never throws: failures are stored on the job. */
export async function runJob(s: Studio, projectId: string, id: string, opts: { runner?: Runner; manual?: boolean } = {}): Promise<ScheduledJob> {
  const job = getJob(s, projectId, id);
  if (busy.has(id)) return job;
  busy.add(id);
  let status: ScheduledJob["last_status"] = "ok";
  let output = "";
  try {
    if (s.isHalted()) {
      status = "skipped";
      output = "Skipped: the emergency stop is on.";
    } else if (job.kind === "snapshot") {
      const snap = createSnapshot(s, projectId, { kind: "scheduled", label: job.name }, SYSTEM);
      output = `Snapshot ${snap.id}: ${snap.file_count} files${snap.skipped ? `, ${snap.skipped} skipped` : ""}.`;
    } else if (job.kind === "tests" || job.kind === "audit") {
      const r = await runHealthCheck(s, projectId, job.kind, { runner: opts.runner, a: SYSTEM });
      status = r.ok ? "ok" : "failed";
      output = job.kind === "tests" ? `${r.ok ? "Passed" : "Failed"}${r.summary.passed != null ? `: ${r.summary.passed} passed, ${r.summary.failed ?? 0} failed` : ""}.` : r.ok ? `Audit: ${JSON.stringify(r.summary.vulnerabilities)}` : "The audit output couldn't be read.";
    } else if (job.kind === "backup") {
      output = `Backup ${createBackup(s, "auto").name}.`;
    } else if (job.kind === "agent_prompt") {
      // It goes into the current chat: sent without one, it would make another chat the current one.
      const m = sendMessage(s, projectId, { conversation_id: currentConversation(s, projectId)?.id, recipient: job.agent as AgentId, kind: "message",body: `[Scheduled job "${job.name}"]\n\n${job.prompt}`, metadata: { scheduled_job: job.id } }, USER);
      const managed = (getProject(s, projectId).settings as any)?.managed;
      output = `Message ${m.id} sent to ${job.agent}.${managed?.enabled && managed?.agents?.[job.agent!] ? (stoppedAt(s, projectId) ? " It isn't started: you used Emergency stop, so it waits for a message from you." : " Managed mode will wake it.") : " Managed mode is off for it, so it reads the message next time it checks its inbox."}`;
    }
  } catch (e: any) {
    status = "failed";
    output = e?.message ?? String(e);
  } finally {
    busy.delete(id);
  }
  const t = new Date();
  s.db.run(
    "UPDATE scheduled_jobs SET last_run_at = ?, last_status = ?, last_output = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
    t.toISOString(), status, output.slice(0, 4000), opts.manual ? job.next_run_at : nextRun(job, t).toISOString(), t.toISOString(), id,
  );
  s.log(SYSTEM, projectId, "job.run", { type: "job", id }, { status, manual: !!opts.manual });
  if (status === "failed") s.notify(projectId, "scheduled_job", `Scheduled job failed: ${job.name}`, output.slice(0, 300), "warning");
  s.emit({ topic: "jobs", project_id: projectId });
  return getJob(s, projectId, id);
}

/** Runs every enabled job that is due. Called by the scheduler every 30 seconds. */
export async function runDueJobs(s: Studio, at = new Date(), opts: { runner?: Runner } = {}) {
  const due = s.db.all<any>("SELECT id, project_id FROM scheduled_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?", at.toISOString());
  const ran: string[] = [];
  for (const j of due) {
    const archived = s.db.get<any>("SELECT status FROM projects WHERE id = ?", j.project_id)?.status === "archived";
    if (archived) continue;
    await runJob(s, j.project_id, j.id, opts);
    ran.push(j.id);
  }
  return ran;
}

/** Starts the 30-second scheduler. Returns a stop function. */
export function startScheduler(s: Studio, everyMs = 30_000) {
  let active = false;
  const t = setInterval(() => {
    if (active) return;
    active = true;
    runDueJobs(s)
      .catch((e) => console.error("[core] scheduler failed:", e))
      .finally(() => (active = false));
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
