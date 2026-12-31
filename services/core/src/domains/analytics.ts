// Analytics (L4): per-agent metrics and history, measured from what Brimtail actually recorded.
// Every rate comes with its sample size (n). Things Brimtail can't measure are listed as "not tracked"
// with the reason, never estimated.
import type { AgentId } from "@brimtail/shared-types";
import { AGENT_IDS } from "@brimtail/shared-types";
import { json } from "../db.js";
import type { Studio } from "../studio.js";
import { didWorkOn, minutesOn, scorecards, taskSpans } from "./team.js";

export interface Rate {
  value: number | null;
  n: number;
  detail: string;
}

const rate = (hit: number, n: number, detail: string): Rate => ({ value: n ? Math.round((hit / n) * 100) : null, n, detail });
const day = (iso: string) => iso.slice(0, 10);

export function medianMinutes(sorted: readonly number[]): number | null {
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

export function analytics(s: Studio, projectId: string | null, days = 30) {
  days = Math.min(Math.max(Math.round(days) || 30, 1), 365);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const scope = projectId ? "AND project_id = ?" : "";
  const P = projectId ? [projectId] : [];
  const cards = scorecards(s, projectId).filter((c) => c.completed_at >= since);

  const agents = AGENT_IDS.map((agent) => {
    const mine = cards.filter((c) => c.agent_id === agent);
    const worked = cards.filter((c) => c.agent_id === agent || (c.handed_off_from === agent && didWorkOn(s, c.task_id, agent)));
    const reviewed = mine.filter((c) => {
      const ev = s.db.all<any>("SELECT actor, details FROM task_events WHERE task_id = ? AND kind = 'review'", c.task_id);
      return ev.some((e) => e.actor !== agent && json<any>(e.details, {}).verdict !== "requested");
    });
    const firstPass = reviewed.filter((c) => c.review_rounds === 0 && c.reopened === 0 && c.user_changes === 0);
    const mins = worked.map((c) => minutesOn(s, c.task_id, c.completed_at, agent)).filter((m): m is number => m !== null && m >= 0).sort((a, b) => a - b);
    const runs = s.db.all<any>(`SELECT status, started_at, finished_at FROM managed_runs WHERE agent = ? AND started_at >= ? ${scope}`, agent, since, ...P);
    const finished = runs.filter((r) => r.status !== "running");
    const failed = finished.filter((r) => r.status === "failed" || r.status === "timed_out").length;
    const runMinutes = Math.round(finished.reduce((n, r) => n + (r.finished_at ? Date.parse(r.finished_at) - Date.parse(r.started_at) : 0), 0) / 60_000);
    const hand = s.db.all<any>(`SELECT status FROM handoffs WHERE from_agent = ? AND created_at >= ? ${scope}`, agent, since, ...P);
    const settled = hand.filter((h) => h.status !== "pending");
    const reopened = s.db.get<any>(
      `SELECT COUNT(*) n FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE e.kind = 'reopened' AND t.assigned_agent = ? AND e.created_at >= ? ${projectId ? "AND e.project_id = ?" : ""}`,
      agent, since, ...P,
    )?.n ?? 0;
    // Its own ratings (the latest per task, also on work it passed on), and the reviews it did for others.
    const ratings = new Map(s.db.all<any>(`SELECT task_id, details FROM task_events WHERE kind = 'self_assessment' AND actor = ? AND created_at >= ? ${scope} ORDER BY created_at, rowid`, agent, since, ...P).filter((e) => didWorkOn(s, e.task_id, agent) || s.db.get("SELECT 1 FROM tasks WHERE id = ? AND assigned_agent = ?", e.task_id, agent)).map((e) => [e.task_id, Number(json<any>(e.details, {}).rating)]));
    const verdicts = s.db.all<any>(`SELECT task_id, details FROM task_events WHERE kind = 'review' AND actor = ? AND created_at >= ? ${scope}`, agent, since, ...P).filter((e) => json<any>(e.details, {}).verdict !== "requested");
    const found = s.db.get<any>(`SELECT COUNT(*) n FROM review_findings WHERE reviewer = ? AND created_at >= ? ${scope}`, agent, since, ...P)?.n ?? 0;
    const avgScore = mine.length ? Math.round(mine.reduce((n, c) => n + c.score, 0) / mine.length) : null;
    return {
      agent: agent as AgentId,
      // A task both worked on (started by one, finished by the other) counts for both.
      tasks_completed: worked.length,
      avg_score: { value: avgScore, n: mine.length, detail: "Average evidence-based task score (Team → Track record explains the deductions). A task both worked on is scored for the one who finished it" } as Rate,
      first_pass_review: rate(firstPass.length, reviewed.length, "Reviewed tasks approved without changes requested or reopening"),
      avg_task_minutes: { value: mins.length ? Math.round(mins.reduce((a, b) => a + b, 0) / mins.length) : null, n: mins.length, detail: "From claiming a task to completing it or passing it on: only the agent's own part of a shared task" } as Rate,
      median_task_minutes: { value: medianMinutes(mins), n: mins.length, detail: "Middle duration, averaging the two middle durations for an even number of tasks" } as Rate,
      self_rating: { value: ratings.size ? Math.round(([...ratings.values()].reduce((x, y) => x + y, 0) / ratings.size) * 10) / 10 : null, n: ratings.size, detail: "How the agent rated its own work, out of 10. Compare it with the task score" } as Rate,
      reviews_done: new Set(verdicts.map((e) => e.task_id)).size,
      findings_raised: found,
      failed_runs: rate(failed, finished.length, "Managed-mode runs that failed or timed out (usage limits not counted as failures)"),
      run_minutes: runMinutes,
      runs: finished.length,
      handoff_success: rate(settled.filter((h) => h.status === "accepted").length, settled.length, "Handoffs this agent sent that the other agent accepted"),
      reopened_tasks: reopened,
    };
  });

  // History, one point per day.
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(day(new Date(Date.now() - i * 86_400_000).toISOString()));
  const completedByDay = dayList.map((d) => ({
    day: d,
    ...Object.fromEntries(AGENT_IDS.map((a) => [a, cards.filter((c) => (c.agent_id === a || (c.handed_off_from === a && didWorkOn(s, c.task_id, a))) && day(c.completed_at) === d).length])),
  }));
  const runsAll = s.db.all<any>(`SELECT agent, status, started_at FROM managed_runs WHERE started_at >= ? ${scope}`, since, ...P);
  const runsByDay = dayList.map((d) => {
    const r = runsAll.filter((x) => day(x.started_at) === d);
    return { day: d, ok: r.filter((x) => x.status === "succeeded").length, failed: r.filter((x) => x.status === "failed" || x.status === "timed_out").length, other: r.filter((x) => !["succeeded", "failed", "timed_out"].includes(x.status)).length };
  });
  // Usage is per account, not per project: real reported values only (no estimates).
  const usage = Object.fromEntries(
    AGENT_IDS.map((a) => [
      a,
      s.db
        .all<any>("SELECT percent_remaining p, weekly_percent_remaining w, source, created_at t FROM usage_snapshots WHERE agent_id = ? AND created_at >= ? AND (percent_remaining IS NOT NULL OR weekly_percent_remaining IS NOT NULL) ORDER BY created_at", a, since)
        .slice(-400),
    ]),
  );

  // What the agents' tool calls returned to them (≈ 4 characters per token), by tool. Only calls made
  // since Brimtail started recording sizes are counted.
  const logRows = s.db.all<any>(
    `SELECT actor, action, details FROM activity_logs WHERE action LIKE 'tool.%' AND created_at >= ? ${projectId ? "AND project_id = ?" : ""} ORDER BY id DESC LIMIT 50000`,
    since,
    ...P,
  );
  const byTool = new Map<string, { tool: string; calls: number; chars: number; claude: number; codex: number }>();
  for (const r of logRows) {
    const d = json<any>(r.details, {});
    if (typeof d.resp_chars !== "number") continue;
    const tool = r.action.slice(5);
    const e = byTool.get(tool) ?? { tool, calls: 0, chars: 0, claude: 0, codex: 0 };
    e.calls++;
    e.chars += d.resp_chars;
    if (r.actor === "claude" || r.actor === "codex") e[r.actor as "claude" | "codex"] += d.resp_chars;
    byTool.set(tool, e);
  }
  const loaded = [...byTool.values()]
    .map((e) => ({ tool: e.tool, calls: e.calls, approx_tokens: Math.round(e.chars / 4), avg_tokens: Math.round(e.chars / 4 / e.calls), claude_tokens: Math.round(e.claude / 4), codex_tokens: Math.round(e.codex / 4) }))
    .sort((a, b) => b.approx_tokens - a.approx_tokens);

  return {
    days,
    loaded,
    per_task: usagePerTask(s, projectId),
    agents,
    completed_by_day: completedByDay,
    runs_by_day: runsByDay,
    usage,
    not_tracked: [
      { metric: "Idle time", why: "Brimtail only sees agents while they call it; time between calls isn't necessarily idle. Run time in managed mode is shown instead." },
    ],
  };
}

/**
 * Usage per finished task (automatic runs only), per skill, with repeat mistakes alongside, so fresh
 * starts can be shown to save usage without making the agents worse. Counts new tokens (sent for the
 * first time, plus written); the conversation re-read from the cache at every step is shown apart,
 * because it's far cheaper. A run during which several tasks were worked on is split between them.
 * Runs from before Brimtail kept the two apart aren't counted.
 */
export function usagePerTask(s: Studio, projectId: string | null) {
  const tasks = s.db
    .all<any>(
      `SELECT t.id, t.skill_area, t.completed_at, t.project_id
       FROM tasks t WHERE t.status = 'completed' AND t.kind <> 'review' AND t.assigned_agent IS NOT NULL ${projectId ? "AND t.project_id = ?" : ""}
      ORDER BY t.completed_at DESC LIMIT 300`,
      ...(projectId ? [projectId] : []),
    )
    .map((t) => ({ ...t, spans: taskSpans(s, t.id, t.completed_at) }))
    .filter((t) => t.spans.length);
  const use = new Map<string, { fresh: number; cached: number }>();
  const runs = s.db.all<any>(
    `SELECT project_id, agent, started_at, COALESCE(finished_at, started_at) ended, tokens_in, tokens_cached, tokens_out FROM managed_runs
      WHERE tokens_in IS NOT NULL AND tokens_cached IS NOT NULL ${projectId ? "AND project_id = ?" : ""}`,
    ...(projectId ? [projectId] : []),
  );
  for (const r of runs) {
    const during = tasks.filter((t) => t.project_id === r.project_id && t.spans.some((x: { agent: string; from: string; to: string }) => x.agent === r.agent && r.started_at <= x.to && r.ended >= x.from));
    for (const t of during) {
      const u = use.get(t.id) ?? { fresh: 0, cached: 0 };
      u.fresh += (Math.max(0, r.tokens_in - r.tokens_cached) + (r.tokens_out ?? 0)) / during.length;
      u.cached += r.tokens_cached / during.length;
      use.set(t.id, u);
    }
  }
  const by = new Map<string, { skill: string; tasks: number; tokens: number; cached: number; repeats: number }>();
  for (const t of tasks) {
    const u = use.get(t.id);
    if (!u) continue;
    const skill = t.skill_area ?? "general";
    const e = by.get(skill) ?? { skill, tasks: 0, tokens: 0, cached: 0, repeats: 0 };
    e.tasks++;
    e.tokens += u.fresh;
    e.cached += u.cached;
    e.repeats += s.db.get<{ n: number }>("SELECT COUNT(*) n FROM review_findings WHERE task_id = ? AND repeat_of IS NOT NULL", t.id)?.n ?? 0;
    by.set(skill, e);
  }
  return [...by.values()]
    .map((e) => ({ ...e, tokens: Math.round(e.tokens), cached: Math.round(e.cached), avg_tokens: Math.round(e.tokens / e.tasks), avg_cached: Math.round(e.cached / e.tasks) }))
    .sort((a, b) => b.tasks - a.tasks);
}
