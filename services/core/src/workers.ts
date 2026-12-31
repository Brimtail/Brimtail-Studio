// Starts and ends workers (domains/workers.ts says who they are and what they may do). Brimtail starts
// one when you switched Workers on for the project, the main AI is in the middle of a task of its
// own, and a review waits for it or a task is ready that nobody is on. One job, then: the result in
// the chat, its program stopped, its locks released and its key revoked for good. Whatever ends it
// (done, crash, time limit, stop, Brimtail closing), it ends through finish(), exactly once.
import fs from "node:fs";
import path from "node:path";
import type { AgentId, ManagedSettings } from "@brimtail/shared-types";
import { AGENT_IDS } from "@brimtail/shared-types";
import { newId, now } from "./db.js";
import { SYSTEM, type Studio } from "./studio.js";
import type { RunOutcome } from "./managed.js";
import { release as releaseBridges } from "./bridges.js";
import { closeBrowser } from "./testBrowser.js";
import { pausedAt } from "./domains/pause.js";
import { sendMessage } from "./domains/messages.js";
import { authorizeSession, revokeSession } from "./domains/projects.js";
import { endOfRun, newConversation } from "./domains/ruleCheck.js";
import { addEvent, getTask, taskFiles, taskQueue } from "./domains/tasks.js";
import { getCollabSettings } from "./domains/team.js";
import { justReset, recordUsage, usageStatus } from "./domains/usage.js";
import { type WorkerJob, type WorkerRow } from "./domains/workers.js";

/** No new worker when the AI has less than this left of its tightest limit. */
export const WORKER_MIN_USAGE = 25;
/** A job a pause or closing Brimtail cut off isn't the worker's doing: another may take it, this often at most. */
export const MAX_INTERRUPTED = 3;
/** A review waits this long first: the main AI may just be getting to it. */
const REVIEW_WAIT_MS = 20_000;
const CLOSED = "Brimtail was closed";
const NAME: Record<AgentId, string> = { claude: "Claude", codex: "Codex" };
const other = (a: AgentId): AgentId => (a === "claude" ? "codex" : "claude");

/** What the coordinator does for the workers. */
export interface WorkerHost {
  settings(projectId: string): ManagedSettings;
  /** The session of the main AI's run that is going right now, or null. */
  mainRun(projectId: string, agent: AgentId): string | null;
  /** Why nothing may start here now (paused, stopped, being updated...), or null. */
  held(projectId: string, agent: AgentId): string | null;
  prompt(projectId: string, w: WorkerRow, job: string[]): string;
  execute(o: { projectId: string; agent: AgentId; sessionId: string; runId: string; prompt: string; cliSession: null; model: string; effort: string; onStop: (stop: () => void) => void }): Promise<RunOutcome>;
  record(o: { projectId: string; agent: AgentId; sessionId: string; runId: string; since: string; model: string; effort: string; status: string; outcome: RunOutcome }): void;
  /** A worker ended: its place is free. */
  ended(projectId: string): void;
}

interface Live {
  w: WorkerRow;
  stop: () => void;
  stopping: boolean;
  finished: boolean;
  ended: Promise<void>;
}

const files = (xs: string[]) => new Set(xs.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()));
const MODEL_REFUSED = /model/i;
const REFUSED = /not (found|available|supported|exist)|does ?n.t exist|unknown|invalid|no access|do(es)? not have access|not have access|may not exist/i;

export class WorkerPool {
  private live = new Map<string, Live>();
  private disposed = false;

  constructor(private s: Studio, private host: WorkerHost, private opts: { reviewWaitMs?: number } = {}) {}

  running(projectId?: string): WorkerRow[] {
    return [...this.live.values()].filter((l) => !projectId || l.w.project_id === projectId).map((l) => l.w);
  }

  /** Looks in every project for something a worker could do now. Returns the names it started. */
  check(at = Date.now()): string[] {
    const out: string[] = [];
    if (this.disposed || this.s.isHalted()) return out;
    const max = Math.max(1, Math.min(3, this.s.getSettings().workers_per_agent ?? 1));
    for (const p of this.s.db.all<{ id: string }>("SELECT id FROM projects WHERE status = 'active' AND json_extract(settings, '$.managed.workers') = 1"))
      for (const agent of AGENT_IDS)
        try {
          while (this.running().filter((w) => w.agent === agent).length < max) {
            const job = this.nextJob(p.id, agent, at);
            if (!job) break;
            out.push(this.start(p.id, agent, job.job, job.taskId));
          }
        } catch (e) {
          console.error("[core] starting a worker failed:", e);
          break;
        }
    return out;
  }

  /** The next job for a worker of this AI, if all your conditions hold: reviews first, then tasks. */
  nextJob(projectId: string, agent: AgentId, at = Date.now()): { job: WorkerJob; taskId: string } | null {
    const m = this.host.settings(projectId);
    if (!m.enabled || !m.workers || !m.agents[agent] || this.host.held(projectId, agent)) return null;
    const main = this.host.mainRun(projectId, agent);
    if (!main) return null; // it isn't busy: it does its own work
    const u = usageStatus(this.s, agent);
    if (["limit_reached", "stop_new_tasks", "prepare_handoff"].includes(u.level) || (u.percent_remaining !== null && u.percent_remaining < WORKER_MIN_USAGE) || justReset(this.s, agent, 120_000)) return null;
    // Busy with a task of its own. (Between tasks it does the waiting reviews and picks its next task itself.)
    if (!this.s.db.get("SELECT 1 FROM tasks WHERE project_id = ? AND owner_session_id = ? AND kind <> 'review' AND status IN ('in_progress','testing')", projectId, main)) return null;
    if (m.max_runs_per_hour > 0) {
      const n = this.s.db.get<{ n: number }>("SELECT COUNT(*) n FROM managed_runs WHERE project_id = ? AND agent = ? AND worker IS NOT NULL AND started_at >= ?", projectId, agent, new Date(at - 3_600_000).toISOString())?.n ?? 0;
      if (n >= m.max_runs_per_hour) return null;
    }
    const queue = taskQueue(this.s, projectId, agent);
    // (It may be doing a review right now, in between.)
    const reviewing = this.s.db.get<{ a: string }>("SELECT activity_status AS a FROM sessions WHERE id = ?", main)?.a === "reviewing";
    if (!reviewing)
      for (const t of queue.filter((q) => q.step === "2_review")) {
        const id = t.kind === "review" ? t.review_of : t.id;
        const work = id ? getTask(this.s, projectId, id) : null;
        if (!work || work.assigned_agent !== other(agent)) continue; // never its own side's work
        if (at - Date.parse(work.updated_at) < (this.opts.reviewWaitMs ?? REVIEW_WAIT_MS)) continue;
        const asked = this.s.db.get<{ t: string | null }>("SELECT MAX(created_at) AS t FROM task_events WHERE task_id = ? AND kind = 'review' AND json_extract(details, '$.verdict') = 'requested'", work.id)?.t ?? "";
        if (this.tried(work.id, "review", asked)) continue; // a worker already tried
        return { job: "review", taskId: work.id };
      }
    const used = this.filesInUse(projectId);
    for (const t of queue) {
      if (t.step !== "3_next" || !t.ready || t.status === "backlog" || t.owner_session_id) continue;
      if (this.tried(t.id, "task", "")) continue; // given back once: its main AI does it
      if (this.s.db.get("SELECT 1 FROM decisions WHERE project_id = ? AND status = 'open' AND ref_type = 'task' AND ref_id = ?", projectId, t.id)) continue; // waits for your answer
      const mine = files(t.related_files);
      if ([...mine].some((f) => used.some((x) => x === f || x.startsWith(`${f}/`) || f.startsWith(`${x}/`)))) continue;
      return { job: "task", taskId: t.id };
    }
    return null;
  }

  /** Did a worker have its try at this job? Being cut off by a pause or by closing Brimtail doesn't count (up to a point). */
  private tried(taskId: string, job: WorkerJob, since: string): boolean {
    const past = this.s.db.all<{ status: string }>("SELECT status FROM workers WHERE task_id = ? AND job = ? AND started_at >= ? AND (job = 'task' OR status <> 'running')", taskId, job, since);
    return past.some((w) => w.status !== "interrupted") || past.length >= MAX_INTERRUPTED;
  }

  /** Files somebody is on: locked, or belonging to a task that's being worked on or reviewed. */
  private filesInUse(projectId: string): string[] {
    const locked = this.s.db.all<{ path: string }>("SELECT path FROM file_locks WHERE project_id = ? AND (expires_at IS NULL OR expires_at > ?)", projectId, now()).map((l) => l.path);
    const busy = this.s.db.all<{ id: string }>("SELECT id FROM tasks WHERE project_id = ? AND kind <> 'review' AND status IN ('in_progress','testing','under_review','blocked')", projectId);
    return [...files([...locked, ...busy.flatMap((t) => taskFiles(this.s, getTask(this.s, projectId, t.id)))])];
  }

  /** Starts a worker for one job and returns its name. */
  start(projectId: string, agent: AgentId, job: WorkerJob, taskId: string): string {
    const taken = new Set(this.running(projectId).filter((w) => w.agent === agent).map((w) => w.number));
    let number = 1;
    while (taken.has(number)) number++;
    const name = `${NAME[agent]}-Worker-${number}`;
    // The same access as its main AI's own runs; what's not for workers is refused by name (workerGate).
    const { session } = authorizeSession(this.s, { project_id: projectId, agent_id: agent, label: name }, SYSTEM);
    const w: WorkerRow = { id: newId("wrk"), project_id: projectId, agent, number, name, session_id: session.id, run_id: newId("run"), job, task_id: taskId, status: "running", started_at: now(), ended_at: null, model: null };
    const title = getTask(this.s, projectId, taskId).title;
    const what = job === "review" ? `review of "${title}" (${NAME[other(agent)]}'s work)` : `"${title}"`;
    this.s.db.tx(() => {
      this.s.db.run("UPDATE sessions SET managed = 1, worker = ?, activity_status = 'working', current_activity = ?, current_task_id = ? WHERE id = ?", name, `${job === "review" ? "Reviewing" : "Working on"} "${title}"`.slice(0, 300), taskId, session.id);
      this.s.db.run(
        "INSERT INTO workers (id, project_id, agent, number, name, session_id, run_id, job, task_id, status, started_at) VALUES (?,?,?,?,?,?,?,?,?,'running',?)",
        w.id, projectId, agent, number, name, session.id, w.run_id, job, taskId, w.started_at,
      );
      this.s.db.run(
        "INSERT INTO managed_runs (id, project_id, agent, session_id, reason, status, started_at, worker) VALUES (?,?,?,?,?,'running',?,?)",
        w.run_id, projectId, agent, session.id, `${job === "review" ? "the " : ""}${what}`, w.started_at, name,
      );
      // Its main AI doesn't need to be told to do this any more.
      this.s.db.run(
        `INSERT OR IGNORE INTO message_reads (message_id, reader, read_at)
           SELECT id, ?1, ?2 FROM messages WHERE project_id = ?3 AND recipient = ?1 AND kind IN ('task_assignment', ?4) AND json_extract(metadata, '$.task_id') = ?5`,
        agent, w.started_at, projectId, job === "review" ? "review_request" : "task_assignment", taskId,
      );
    });
    newConversation(this.s, session.id);
    this.s.log(SYSTEM, projectId, "worker.start", { type: "task", id: taskId }, { worker: name, job });
    this.say(w, `Brimtail started ${name}: ${what}.`);
    const l: Live = { w, stop: () => {}, stopping: false, finished: false, ended: Promise.resolve() };
    this.live.set(w.id, l);
    l.ended = this.run(l).catch((e) => {
      console.error("[core] worker failed:", e);
      this.finish(l, "failed", String(e?.message ?? e));
    });
    this.changed(projectId);
    return name;
  }

  private changed(projectId: string) {
    for (const topic of ["managed", "sessions", "tasks"] as const) this.s.emit({ topic, project_id: projectId });
  }

  /** A line in the chat, in the conversation its main AI is in. */
  private say(w: WorkerRow, body: string) {
    try {
      if ((getCollabSettings(this.s, w.project_id).chat_activity ?? "all") === "off") return;
      sendMessage(this.s, w.project_id, { recipient: "user", kind: "progress", body, metadata: { activity: "worker", agent: w.agent, worker: w.name, task_id: w.task_id }, thread_of: w.agent }, SYSTEM);
    } catch {}
  }

  private async run(l: Live) {
    const { w } = l;
    const { model, effort } = this.host.settings(w.project_id).models[w.agent];
    const go = (m: string, e: string) =>
      this.host.execute({
        projectId: w.project_id, agent: w.agent, sessionId: w.session_id, runId: w.run_id!, prompt: this.host.prompt(w.project_id, w, jobText(this.s, w)), cliSession: null, model: m, effort: e,
        onStop: (stop) => {
          l.stop = stop;
          if (l.stopping) stop();
        },
      });
    let outcome = await go(model, effort);
    let used = model;
    // The chosen model can't be used: the one the program picks itself, and you're told.
    const why = `${outcome.error ?? ""}\n${outcome.result ?? ""}`;
    if (!outcome.ok && !outcome.stopped && !outcome.limitHit && model && !l.finished && MODEL_REFUSED.test(why) && REFUSED.test(why)) {
      this.say(w, `${w.name} couldn't use ${model}, so it uses ${NAME[w.agent]}'s standard model for this job.`);
      used = "";
      outcome = await go("", "");
    }
    if (l.finished) return; // Brimtail is closing: already ended
    w.model = outcome.reportedModel ?? (used || null);
    const status = outcome.ok ? "succeeded" : outcome.stopped ? "stopped" : outcome.timedOut ? "timed_out" : outcome.limitHit ? "limit_reached" : "failed";
    try {
      this.host.record({ projectId: w.project_id, agent: w.agent, sessionId: w.session_id, runId: w.run_id!, since: w.started_at, model: used, effort: used ? effort : "", status, outcome });
    } catch (e) {
      console.error("[core] recording a worker's run failed:", e);
    }
    if (outcome.limitHit) recordUsage(this.s, { agent_id: w.agent, source: "limit_error", limit_reached: true, reset_at: outcome.usageReading?.reset_at ?? null, weekly_reset_at: outcome.usageReading?.weekly_reset_at ?? null, note: (outcome.error ?? "usage limit").slice(0, 300), project_id: w.project_id, quiet: true }, SYSTEM);
    this.finish(l, outcome.ok ? null : outcome.stopped ? "stopped" : "failed", outcome.limitHit ? "it ran out of usage" : outcome.timedOut ? "it ran out of time" : outcome.stopped ? "it was stopped" : outcome.ok ? "" : (outcome.error ?? "it failed").slice(0, 200), outcome.ok);
  }

  /** The one way a worker ends. ended = null: look at the work itself to see whether it's done. */
  private finish(l: Live, ended: "failed" | "stopped" | null, why = "", checkRules = false) {
    if (l.finished) return;
    l.finished = true;
    this.live.delete(l.w.id);
    if (checkRules)
      try {
        endOfRun(this.s, { projectId: l.w.project_id, agentId: l.w.agent, sessionId: l.w.session_id });
      } catch (e) {
        console.error("[core] rule check of a worker failed:", e);
      }
    endWorker(this.s, l.w, ended, why, this.disposed);
    this.changed(l.w.project_id);
    try {
      this.host.ended(l.w.project_id);
    } catch (e) {
      console.error("[core] after a worker:", e);
    }
  }

  /** Stops workers (all, one project's, or those on these tasks) and waits until they've ended. */
  async stop(which: { projectId?: string; taskIds?: string[]; id?: string } = {}, waitMs = 20_000): Promise<boolean> {
    const list = [...this.live.values()].filter((l) => (!which.projectId || l.w.project_id === which.projectId) && (!which.taskIds || which.taskIds.includes(l.w.task_id)) && (!which.id || l.w.id === which.id));
    for (const l of list) {
      l.stopping = true;
      l.stop();
    }
    if (!list.length) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const all = Promise.all(list.map((l) => l.ended)).then(() => true);
    const late = new Promise<boolean>((ok) => (timer = setTimeout(() => ok(false), waitMs)));
    const r = await Promise.race([all, late]);
    clearTimeout(timer);
    return r;
  }

  stopAll(): number {
    for (const l of this.live.values()) {
      l.stopping = true;
      l.stop();
    }
    return this.live.size;
  }

  /** Brimtail is closing: every worker is ended now (its access goes, its work goes back), then its program is stopped. */
  shutdown(): number {
    this.disposed = true;
    const list = [...this.live.values()];
    for (const l of list) {
      l.stopping = true;
      try {
        this.finish(l, "stopped", CLOSED);
      } catch (e) {
        console.error("[core] ending a worker failed:", e);
      }
      l.stop();
    }
    return list.length;
  }
}

/** The job, as the worker reads it. */
function jobText(s: Studio, w: WorkerRow): string[] {
  const t = getTask(s, w.project_id, w.task_id);
  const list = taskFiles(s, t).slice(0, 30);
  return w.job === "review"
    ? [
        `Your one job: review "${t.title}" (${t.id}), ${NAME[other(w.agent)]}'s work.${list.length ? ` Files: ${list.join(", ")}.` : ""}`,
        `1. Call session_start (once). 2. Open the task (task_get), then check the work itself against every acceptance criterion: read the files, run the tests, open pages in the test browser. 3. Answer with agent_submit_review for ${t.id}: approve it, or list the real faults as findings. That sends your verdict, so no separate message is needed.`,
        "If you aren't allowed to run a check, check it another way (read the code, the test browser, Python). Never approve what you couldn't check: if it still can't be confirmed, stop and say which check is missing.",
        "You review only: don't change the project's files. Test files of your own go in .brimtail-temp/.",
      ]
    : [
        `Your one job: do "${t.title}" (${t.id}).${list.length ? ` Files: ${list.join(", ")}.` : ""}`,
        `1. Call session_start (once). 2. Claim ${t.id} (task_claim), read its lessons, lock each file before you edit it, and do the whole task. 3. Test it, rate it (task_self_assess) and ask ${NAME[other(w.agent)]} for the review (agent_request_review, with what_worked and what_didnt).`,
        `Other AIs are working in this project at the same time. A file someone else has locked isn't yours to change. If you can't finish without it, save where you are (task_update with progress) and stop: ${NAME[w.agent]} takes the task over.`,
      ];
}

/** Did it do its job? Judged by what's really there, not by what it says. */
function jobDone(s: Studio, w: WorkerRow): { done: boolean; result: string } {
  const t = s.db.get<{ title: string; status: string }>("SELECT title, status FROM tasks WHERE id = ?", w.task_id);
  if (!t) return { done: true, result: "the task was deleted" };
  if (w.job === "review") {
    const e = s.db.get<{ v: string }>("SELECT json_extract(details, '$.verdict') AS v FROM task_events WHERE task_id = ? AND kind = 'review' AND session_id = ? AND json_extract(details, '$.verdict') <> 'requested' ORDER BY rowid DESC LIMIT 1", w.task_id, w.session_id);
    if (e) return { done: true, result: `reviewed "${t.title}": ${e.v === "approved" ? "approved" : "asked for changes"}` };
    return { done: t.status !== "under_review", result: `"${t.title}" no longer needs a review` };
  }
  const mine = s.db.get("SELECT 1 FROM task_events WHERE task_id = ? AND session_id = ? AND ((kind = 'review' AND json_extract(details, '$.verdict') = 'requested') OR kind = 'completed')", w.task_id, w.session_id);
  if (mine) return { done: true, result: t.status === "completed" ? `finished "${t.title}"` : `finished "${t.title}" and sent it for review` };
  return { done: ["completed", "cancelled", "failed"].includes(t.status), result: `"${t.title}" is ${t.status}` };
}

/**
 * Ends a worker: its key stops working for good, its locks and views go, and a job that isn't done
 * goes back to its main AI with the files and notes. Also used for leftovers when Brimtail starts.
 */
function endWorker(s: Studio, w: WorkerRow, ended: "failed" | "stopped" | null, why: string, quiet: boolean) {
  const { done, result } = jobDone(s, w);
  const cutOff = ended !== "failed" && (why === CLOSED || !!pausedAt(s, w.project_id));
  const status = done ? "done" : cutOff ? "interrupted" : ended ?? "unfinished";
  // Access first: whatever fails after this, its key is gone.
  const touched = s.db.all<{ f: string }>("SELECT DISTINCT json_extract(details, '$.path') AS f FROM activity_logs WHERE session_id = ? AND action = 'lock.acquire' AND json_extract(details, '$.path') IS NOT NULL", w.session_id).map((x) => x.f).filter((f) => !/^\.brimtail-temp(\/|$)/i.test(f));
  revokeSession(s, w.session_id, SYSTEM); // also releases its locks and its task
  for (const f of [path.join(s.dataDir, "managed", `${w.session_id}.token`)]) fs.rmSync(f, { force: true });
  s.db.run("UPDATE workers SET status = ?, ended_at = ?, model = COALESCE(?, model) WHERE id = ?", status, now(), w.model, w.id);
  s.db.run("UPDATE managed_runs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'", ended === "failed" ? "failed" : "stopped", why || null, now(), w.run_id);
  s.emit({ topic: "locks", project_id: w.project_id });
  try {
    closeBrowser(s, w.project_id, w.name);
    releaseBridges(s, w.project_id, w.name);
  } catch (e) {
    console.error("[core] a worker's views:", e);
  }
  s.log(SYSTEM, w.project_id, "worker.end", { type: "task", id: w.task_id }, { worker: w.name, job: w.job, status, ...(why ? { why } : {}) });
  const main = NAME[w.agent];
  const line = done ? `${w.name} is done: ${result}.` : `${w.name} stopped before it was done${why ? ` (${why})` : ""}. ${main} gets the ${w.job === "review" ? "review" : "task"} back.`;
  const tell = (recipient: "user" | AgentId, body: string, kind: "progress" | "task_assignment", metadata: Record<string, unknown>) => {
    try {
      sendMessage(s, w.project_id, { recipient, kind, body, metadata: { worker: w.name, agent: w.agent, task_id: w.task_id, ...metadata }, thread_of: w.agent }, SYSTEM);
    } catch (e) {
      console.error("[core] a worker's result:", e);
    }
  };
  const shown = (getCollabSettings(s, w.project_id).chat_activity ?? "all") !== "off" || !done;
  if (shown) tell("user", line, "progress", { activity: "worker" });
  if (done) return tell(w.agent, line, "progress", { no_wake: true, ...(shown ? { repeats_activity: true } : {}) }); // the chat shows it once
  const t = getTask(s, w.project_id, w.task_id);
  if (w.job === "task") addEvent(s, t, "release", SYSTEM, { note: `${w.name} stopped before it was done${why ? ` (${why})` : ""}.`, files: touched });
  if (ended === "failed") s.notify(w.project_id, "agent_error", `${w.name} stopped`, why, "warning");
  tell(
    w.agent,
    w.job === "review"
      ? `${w.name} didn't finish the review of "${t.title}" (${t.id})${why ? `: ${why}` : ""}. It's yours again: review it when you've finished what you're on.`
      : `${w.name} didn't finish "${t.title}" (${t.id})${why ? `: ${why}` : ""}. It's yours again. ${touched.length ? `Files it worked on: ${touched.slice(0, 20).join(", ")}.` : "It hadn't changed any files."}${t.progress ? ` Its notes: ${t.progress.slice(0, 1000)}` : ""} Claim it when you've finished what you're on.`,
    "task_assignment",
    quiet ? { no_wake: true } : {},
  );
}

/** Brimtail just started: workers that were running when it closed or crashed are ended properly, and no worker's key stays valid. */
export function cleanupWorkers(s: Studio): number {
  const left = s.db.all<any>("SELECT * FROM workers WHERE status = 'running'") as WorkerRow[];
  for (const w of left)
    try {
      endWorker(s, w, "stopped", CLOSED, true);
    } catch (e) {
      console.error("[core] ending a leftover worker failed:", e);
    }
  for (const x of s.db.all<{ id: string }>("SELECT id FROM sessions WHERE worker IS NOT NULL AND status = 'authorized'")) revokeSession(s, x.id, SYSTEM);
  return left.length;
}


