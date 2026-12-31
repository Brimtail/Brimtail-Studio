import type { AgentId, UsageSnapshot, UsageStatus } from "@brimtail/shared-types";
import { AGENT_IDS, thresholdsFor } from "@brimtail/shared-types";
import { newId, now } from "../db.js";
import { invalid } from "../errors.js";
import { SYSTEM, USER, type Actx, type Studio } from "../studio.js";
import { setAgentSessionsStatus } from "./projects.js";
import { createHandoff } from "./handoffs.js";
import { handOffTask } from "./tasks.js";
import { sendMessage } from "./messages.js";

const rowToSnap = (r: any): UsageSnapshot => ({ ...r, limit_reached: !!r.limit_reached });

export function latestSnapshot(s: Studio, agent: AgentId): UsageSnapshot | null {
  const r = s.db.get("SELECT * FROM usage_snapshots WHERE agent_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", agent);
  return r ? rowToSnap(r) : null;
}

export function usageHistory(s: Studio, agent: AgentId, limit = 100): UsageSnapshot[] {
  return s.db.all("SELECT * FROM usage_snapshots WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?", agent, limit).map(rowToSnap);
}

/** Never invents a number: with no reported percentage the level is "unknown". */
export function usageStatus(s: Studio, agent: AgentId): UsageStatus {
  const snap = latestSnapshot(s, agent);
  const th = thresholdsFor(s.getSettings(), agent);
  const lastOk = s.db.get<{ t: string }>(
    "SELECT MAX(last_activity_at) AS t FROM sessions WHERE agent_id = ?",
    agent,
  )?.t ?? null;
  // Once a window's reset time has passed, its old number is stale: treat it as unknown, never
  // as still low (otherwise an agent that hit a limit could never be woken to get a fresh reading).
  const passed = (t: string | null | undefined) => !!t && Date.parse(t) <= Date.now();
  const sessionStale = passed(snap?.reset_at);
  const weeklyStale = passed(snap?.weekly_reset_at);
  // A window that reads 0% is what stopped the agent: only its own reset lifts the limit (the
  // 5-hour one resetting says nothing about the weekly one). Without a 0% to go by, either does.
  const out = (v: number | null | undefined) => typeof v === "number" && v <= 0;
  const sessionOut = out(snap?.percent_remaining);
  const weeklyOut = out(snap?.weekly_percent_remaining);
  const resetPassed =
    !!snap?.limit_reached &&
    (sessionOut || weeklyOut ? (!sessionOut || sessionStale) && (!weeklyOut || weeklyStale) : sessionStale || weeklyStale);
  const session = sessionStale ? null : (snap?.percent_remaining ?? null);
  const weekly = weeklyStale ? null : (snap?.weekly_percent_remaining ?? null);
  // Warnings follow whichever window is closer to running out.
  const pct = session === null ? weekly : weekly === null ? session : Math.min(session, weekly);
  const tightest: UsageStatus["tightest"] = pct === null ? null : pct === session ? "5-hour" : "weekly";
  let level: UsageStatus["level"] = "unknown";
  if (snap?.limit_reached && !resetPassed) level = "limit_reached";
  else if (pct !== null) {
    level = pct <= th.stop_new_tasks ? "stop_new_tasks" : pct <= th.prepare_handoff ? "prepare_handoff" : pct <= th.info ? "info" : "ok";
  }
  const availability: UsageStatus["availability"] =
    level === "limit_reached" ? "unavailable" : level === "stop_new_tasks" ? "limited" : pct !== null ? "available" : "unknown";
  return {
    agent_id: agent,
    percent_remaining: pct,
    session_percent_remaining: session,
    weekly_percent_remaining: weekly,
    weekly_reset_at: snap?.weekly_reset_at ?? null,
    tightest,
    // The reset that matters: the one for the limit that's about to run out.
    tightest_reset_at: tightest === "weekly" ? (snap?.weekly_reset_at ?? null) : tightest === "5-hour" ? (snap?.reset_at ?? null) : null,
    remaining_text: snap?.remaining_text ?? null,
    reset_at: snap?.reset_at ?? null,
    // A reset time passing is NOT confirmation; it only means availability is unknown again.
    limit_reached: !!snap?.limit_reached && !resetPassed,
    level,
    last_update: snap?.created_at ?? null,
    last_successful_execution: lastOk,
    availability,
  };
}

/** The reset that lifts the limit a reading reports, or null when it doesn't say. */
function liftsAt(r: { percent_remaining?: number | null; weekly_percent_remaining?: number | null; reset_at?: string | null; weekly_reset_at?: string | null }): string | null {
  const out = [r.percent_remaining === 0 ? r.reset_at : null, r.weekly_percent_remaining === 0 ? r.weekly_reset_at : null].filter((x): x is string => !!x);
  if (r.percent_remaining === 0 && !r.reset_at) return null;
  if (r.weekly_percent_remaining === 0 && !r.weekly_reset_at) return null;
  return out.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? (r.percent_remaining == null && r.weekly_percent_remaining == null ? r.reset_at ?? r.weekly_reset_at ?? null : null);
}

/** When an agent at its limit is expected back (a limit error often doesn't say, so the readings before it count too). */
export function limitEndsAt(s: Studio, agent: AgentId): string | null {
  if (usageStatus(s, agent).level !== "limit_reached") return null;
  for (const x of usageHistory(s, agent, 10)) {
    if (!x.limit_reached) break;
    const at = liftsAt(x);
    // (Its time came moments ago: the service is just slow to let it back in.)
    if (at) return Date.parse(at) > Date.now() - 30 * 60_000 ? at : null;
  }
  return null;
}

/** Its limit's reset time came less than graceMs ago and no newer reading confirms it: too early to start it. */
export function justReset(s: Studio, agent: AgentId, graceMs: number): boolean {
  const x = latestSnapshot(s, agent);
  const at = x?.limit_reached ? liftsAt(x) : null;
  return !!at && Date.parse(at) <= Date.now() && Date.now() - Date.parse(at) < graceMs;
}

export function recordUsage(
  s: Studio,
  input: {
    agent_id: AgentId;
    source: UsageSnapshot["source"];
    percent_remaining?: number | null;
    weekly_percent_remaining?: number | null;
    remaining_text?: string | null;
    reset_at?: string | null;
    weekly_reset_at?: string | null;
    limit_reached?: boolean;
    note?: string | null;
    project_id?: string | null;
    /** Record it without the usual reaction (notices, handoff): used while retrying a wake-up after a reset. */
    quiet?: boolean;
  },
  a: Actx = USER,
): UsageStatus {
  if (!AGENT_IDS.includes(input.agent_id)) throw invalid("Unknown agent");
  const pct = input.percent_remaining ?? null;
  const weekly = input.weekly_percent_remaining ?? null;
  for (const [name, v] of [["5-hour %", pct], ["weekly %", weekly]] as const)
    if (v !== null && (typeof v !== "number" || v < 0 || v > 100)) throw invalid(`${name} must be 0-100`);
  for (const r of [input.reset_at, input.weekly_reset_at])
    if (r && Number.isNaN(Date.parse(r))) throw invalid("Reset times must be a date/time");
  const before = usageStatus(s, input.agent_id);
  s.db.run(
    "INSERT INTO usage_snapshots (id, agent_id, source, percent_remaining, weekly_percent_remaining, remaining_text, reset_at, weekly_reset_at, limit_reached, note, session_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    newId("use"),
    input.agent_id,
    input.source,
    pct,
    weekly,
    input.remaining_text ?? null,
    input.reset_at ?? null,
    input.weekly_reset_at ?? null,
    input.limit_reached ? 1 : 0,
    input.note ?? null,
    a.sessionId,
    now(),
  );
  const after = usageStatus(s, input.agent_id);
  s.log(a, input.project_id ?? null, "usage.report", { type: "agent", id: input.agent_id }, { source: input.source, five_hour: pct, weekly, limit: !!input.limit_reached });
  s.emit({ topic: "usage", project_id: null });
  if (!input.quiet) reactToUsage(s, before, after, input.project_id ?? null);
  return after;
}

const NAME: Record<AgentId, string> = { claude: "Claude", codex: "Codex" };

const whenText = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) : "an unknown time";

/**
 * Lets the other agent know, in every project where both agents work (both have a session that
 * was active in the last 24 hours, or managed mode is on). These notices never wake anyone by
 * themselves; the agent reads them the next time it starts.
 */
function tellOtherAgent(s: Studio, agent: AgentId, other: AgentId, body: string) {
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const projects = s.db.all<{ id: string; settings: string }>(
    `SELECT p.id, p.settings FROM projects p WHERE p.status = 'active'
       AND EXISTS (SELECT 1 FROM sessions x WHERE x.project_id = p.id AND x.agent_id = ? AND x.status = 'authorized')
       AND EXISTS (SELECT 1 FROM sessions y WHERE y.project_id = p.id AND y.agent_id = ? AND y.status = 'authorized')`,
    agent,
    other,
  );
  for (const p of projects) {
    const managedOn = !!JSON.parse(p.settings || "{}")?.managed?.enabled;
    const recent = s.db.get("SELECT 1 FROM sessions WHERE project_id = ? AND status = 'authorized' AND last_activity_at >= ?", p.id, since);
    if (!managedOn && !recent) continue;
    try {
      sendMessage(s, p.id, { recipient: other, kind: "progress", body, metadata: { usage_notice: agent }, thread_of: agent }, SYSTEM);
    } catch {
      // e.g. the conversation is closed or at its turn limit: the notification below still reaches the user.
    }
  }
}

function usageLine(u: UsageStatus) {
  const parts: string[] = [];
  if (u.session_percent_remaining !== null) parts.push(`5-hour ${u.session_percent_remaining}% left (resets ${whenText(u.reset_at)})`);
  if (u.weekly_percent_remaining !== null) parts.push(`weekly ${u.weekly_percent_remaining}% left (resets ${whenText(u.weekly_reset_at)})`);
  return parts.join(", ") || "usage unknown";
}

/** Coordinator reaction to threshold crossings. */
function reactToUsage(s: Studio, before: UsageStatus, after: UsageStatus, projectId: string | null) {
  if (before.level === after.level) return;
  const agent = after.agent_id;
  const other: AgentId = agent === "codex" ? "claude" : "codex";
  const left = `${after.percent_remaining}% of its ${after.tightest} limit left`;
  switch (after.level) {
    case "info":
      s.notify(projectId, "usage_warning", `${agent}: ${left}`, "Informational warning.", "info");
      break;
    case "prepare_handoff":
      s.notify(projectId, "usage_warning", `${agent}: ${left} — prepare a handoff`, "", "warning");
      tellOtherAgent(s, agent, other, `Usage update: ${NAME[agent]} is running low (${usageLine(after)}). Be ready to take over its work; it will hand off before it runs out.`);
      break;
    case "stop_new_tasks":
      setAgentSessionsStatus(s, agent, "approaching_usage_limit");
      s.notify(projectId, "usage_warning", `${agent}: ${left} — save a checkpoint and stop starting new tasks`, "", "warning");
      tellOtherAgent(s, agent, other, `Usage update: ${NAME[agent]} is almost out (${usageLine(after)}). It won't start new tasks; expect a handoff.`);
      break;
    case "limit_reached": {
      setAgentSessionsStatus(s, agent, "usage_limit_reached");
      s.notify(projectId, "usage_limit", `${agent} reached its usage limit`, after.reset_at ? `Reset reported for ${after.reset_at}` : "Reset time unknown.", "error");
      tellOtherAgent(s, agent, other, `Usage update: ${NAME[agent]} is out of usage until ${whenText(after.reset_at ?? after.weekly_reset_at)}. Tasks it had started are handed to you; the others wait for it.`);
      handOffOpenWork(s, agent, other);
      if (usageStatus(s, other).level === "limit_reached") {
        s.updateSettings({ halted: true }, SYSTEM);
        setAgentSessionsStatus(s, null, "paused");
        s.notify(null, "agents_unavailable", "Both agents are unavailable", "Development paused safely. Resume when a limit resets.", "error");
      }
      break;
    }
    default:
      if (before.level === "limit_reached" || before.level === "stop_new_tasks") {
        setAgentSessionsStatus(s, agent, "idle");
        s.notify(projectId, "usage_reset", `${agent} usage is available again`, "Confirmed by a new usage report.", "success");
        tellOtherAgent(s, agent, other, `Usage update: ${NAME[agent]} has usage again (${usageLine(after)}).`);
        s.usageAvailable(agent);
      }
  }
}

/** One line describing an agent's usage, for its own instructions. */
export function usageSummary(s: Studio, agent: AgentId) {
  return usageLine(usageStatus(s, agent));
}

/**
 * Records a reading from an automatic source, skipping it when nothing meaningful changed
 * (same numbers within 1 point, same limit state, last reading under 30 minutes old),
 * so the history doesn't fill up with identical entries.
 */
export function recordAutoUsage(
  s: Studio,
  input: { agent_id: AgentId; percent_remaining: number | null; weekly_percent_remaining: number | null; reset_at: string | null; weekly_reset_at: string | null; limit_reached: boolean; note?: string },
): UsageStatus | null {
  const last = latestSnapshot(s, input.agent_id);
  // Still the old 0% although its reset time has come: the tool hasn't caught up yet. That says nothing
  // new, and must not be taken for "usage is back".
  const lifts = input.limit_reached ? liftsAt(input) : null;
  if (last?.limit_reached && lifts && Date.parse(lifts) <= Date.now()) return null;
  const near = (a: number | null, b: number | null) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) < 1);
  if (
    last &&
    last.source === "adapter" &&
    near(last.percent_remaining, input.percent_remaining) &&
    near(last.weekly_percent_remaining, input.weekly_percent_remaining) &&
    last.limit_reached === input.limit_reached &&
    Date.now() - Date.parse(last.created_at) < 30 * 60_000
  )
    return null;
  return recordUsage(s, { ...input, source: "adapter", note: input.note ?? "read automatically" }, SYSTEM);
}

/**
 * The limited agent's STARTED tasks (in progress, testing, blocked) move to the other agent, each
 * with a handoff. Tasks it hasn't started stay with it until its usage is back, and tasks waiting
 * for the other agent's review stay too (the reviewer can't own what it reviews).
 * The receiver finishes its own tasks first, then the handed-over one, then asks the agent that
 * started it for a review.
 */
function handOffOpenWork(s: Studio, from: AgentId, to: AgentId) {
  const rows = s.db.all<any>("SELECT id, project_id, title FROM tasks WHERE assigned_agent = ? AND status IN ('in_progress','testing','blocked')", from);
  for (const t of rows) {
    const pending = s.db.get("SELECT 1 FROM handoffs WHERE task_id = ? AND status = 'pending'", t.id);
    handOffTask(s, t.project_id, t.id, to, `${NAME[from]} reached its usage limit`, SYSTEM);
    if (pending) continue;
    createHandoff(
      s,
      t.project_id,
      {
        task_id: t.id,
        from_agent: from,
        to_agent: to,
        reason: `${NAME[from]} reached its usage limit`,
        next_steps: [
          "Review this handoff and the last checkpoint",
          "Finish your own tasks first",
          `Then claim "${t.title}" and finish its unfinished acceptance criteria`,
          `Check all of it, ${NAME[from]}'s part too, then ask ${NAME[from]} to review it (agent_request_review, with checked_whole). You both say it's right: it's done`,
        ],
      },
      SYSTEM,
    );
  }
}
