// What an agent is doing right now, worked out by Brimtail from what's really going on (is a run going,
// did you stop or pause it, is its work waiting for a review) instead of from the last thing the agent
// said about itself, which stays behind when its run ends.
import type { AgentId } from "@brimtail/shared-types";
import type { Studio } from "../studio.js";
import { pausedAt, pausedReason, stoppedAt } from "./pause.js";
import { sessionState } from "./projects.js";
import { userMustReview } from "./team.js";
import { usageStatus } from "./usage.js";

export type AgentState = ReturnType<typeof sessionState>["state"] | "stopped" | "paused";
const NAME: Record<AgentId, string> = { claude: "Claude", codex: "Codex" };

interface Sess {
  project_id: string;
  agent_id: AgentId;
  activity_status: string;
  current_activity: string | null;
  current_task_id: string | null;
  last_activity_at: string | null;
  connected_at: string | null;
  managed: unknown;
}

/** running = a run is really going for this session; queued = one is about to start. */
export function agentNow(s: Studio, x: Sess, run: { running: boolean; queued?: boolean }): { state: AgentState; why: string; doing: string; task_id: string | null } {
  const taskTitle = (id: string | null) => (id ? s.db.get<{ title: string }>("SELECT title FROM tasks WHERE id = ? AND project_id = ?", id, x.project_id)?.title : undefined);
  if (run.running) {
    const t = taskTitle(x.current_task_id);
    return { state: "running", why: "Brimtail is running it right now (managed mode)", doing: x.current_activity ?? (t ? `On "${t}"` : "Working"), task_id: x.current_task_id };
  }
  const is = (state: AgentState, doing: string, why = doing) => ({ state, why, doing, task_id: null });
  const stopped = stoppedAt(s, x.project_id);
  if (s.isHalted()) return stopped ? is("stopped", "Stopped by you (emergency stop)") : is("stopped", "Stopped: both agents are out of usage");
  if (stopped) return is("stopped", "Stopped by you. Send a message to continue");
  if (pausedAt(s, x.project_id)) {
    const why = pausedReason(s, x.project_id);
    return is("paused", why ? `Paused (${why}). Press Resume to continue` : "Paused by you. Press Resume to continue");
  }
  const usageLimited = usageStatus(s, x.agent_id).level === "limit_reached";
  const review = s.db.get<{ title: string }>("SELECT title FROM tasks WHERE project_id = ? AND assigned_agent = ? AND kind <> 'review' AND status = 'under_review' ORDER BY updated_at DESC LIMIT 1", x.project_id, x.agent_id);
  // A session you run yourself: Brimtail can't see it working, so what it reported (and how long ago) counts.
  const own = sessionState(x, { running: false, usageLimited, awaitingReview: !!review });
  if (!x.managed && (own.state === "active" || own.state === "stale")) return { ...own, doing: own.state === "stale" ? own.why : x.current_activity ?? own.why, task_id: x.current_task_id };
  if (own.state === "disconnected") return is("disconnected", own.why);
  if (usageLimited) return is("usage_limited", own.why);
  if (run.queued) return is("idle", "Starting in a moment");
  if (x.activity_status === "blocked") return is("idle", `Blocked${x.current_activity ? `: ${x.current_activity}` : ""}`, "It said it's blocked");
  if (review) {
    const other: AgentId = x.agent_id === "claude" ? "codex" : "claude";
    return is("awaiting_review", `Waiting for ${userMustReview(s, x.project_id, other) ? "you" : NAME[other]} to review "${review.title}"`);
  }
  return is("idle", "Available");
}
