// Analytics: how each agent is doing, measured from what Brimtail recorded. Every rate shows how many
// cases it's based on (n); anything Brimtail can't measure is listed as not tracked.
import { useState } from "react";
import { useApp, useRpc } from "../lib/hooks";
import { Card, NoProject, PageHeader, Select, Tabs, cn } from "../components/ui";
import { PercentLines, StackedBars, type Series } from "../components/Charts";

interface Rate { value: number | null; n: number; detail: string }
interface AgentStats {
  agent: "codex" | "claude";
  tasks_completed: number;
  avg_score: Rate;
  first_pass_review: Rate;
  avg_task_minutes: Rate;
  median_task_minutes: Rate;
  self_rating: Rate;
  reviews_done: number;
  findings_raised: number;
  failed_runs: Rate;
  run_minutes: number;
  runs: number;
  handoff_success: Rate;
  reopened_tasks: number;
}
interface Data {
  days: number;
  agents: AgentStats[];
  completed_by_day: Record<string, any>[];
  runs_by_day: { day: string; ok: number; failed: number; other: number }[];
  usage: Record<string, { p: number | null; w: number | null; source: string; t: string }[]>;
  not_tracked: { metric: string; why: string }[];
  per_task?: { skill: string; tasks: number; tokens: number; avg_tokens: number; avg_cached: number; repeats: number }[];
  context: { approx_tokens: number; size_chars: number; hidden: number } | null;
  loaded: { tool: string; calls: number; approx_tokens: number; avg_tokens: number; claude_tokens: number; codex_tokens: number }[];
}

const AGENTS: Series[] = [
  { key: "codex", label: "Codex", color: "var(--chart-codex)" },
  { key: "claude", label: "Claude", color: "var(--chart-claude)" },
];
const shortDay = (r: Record<string, any>) => new Date(`${r.day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const mins = (m: number | null) => (m === null ? null : m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`);

export default function AnalyticsPage() {
  const { project } = useApp();
  const [days, setDays] = useState(30);
  const [scope, setScope] = useState<"project" | "all">("project");
  const [win, setWin] = useState<"p" | "w">("p");
  const d = useRpc<Data>("analytics.get", { project_id: scope === "project" ? project?.id : undefined, days }, ["tasks", "managed", "handoffs", "usage"]).data;
  if (!project && scope === "project") return <NoProject />;
  const now = Date.now();
  const rows: { label: string; get: (a: AgentStats) => { v: string | null; n?: number }; help: string }[] = [
    { label: "Tasks completed", get: (a) => ({ v: String(a.tasks_completed) }), help: "Completed tasks the agent worked on in this period. One that was started by one agent and finished by the other counts for both." },
    { label: "Average task score", get: (a) => ({ v: a.avg_score.value === null ? null : `${a.avg_score.value}/100`, n: a.avg_score.n }), help: a0(d)?.avg_score.detail ?? "" },
    { label: "Own rating of its work", get: (a) => ({ v: a.self_rating.value === null ? null : `${a.self_rating.value}/10`, n: a.self_rating.n }), help: a0(d)?.self_rating.detail ?? "" },
    { label: "Reviews done for the other agent", get: (a) => ({ v: `${a.reviews_done}${a.findings_raised ? ` (${a.findings_raised} ${a.findings_raised === 1 ? "problem" : "problems"} found)` : ""}` }), help: "Tasks of the other agent it reviewed, and the problems it found in them" },
    { label: "First-pass review rate", get: (a) => ({ v: a.first_pass_review.value === null ? null : `${a.first_pass_review.value}%`, n: a.first_pass_review.n }), help: a0(d)?.first_pass_review.detail ?? "" },
    { label: "Average task duration", get: (a) => ({ v: mins(a.avg_task_minutes.value), n: a.avg_task_minutes.n }), help: a0(d)?.avg_task_minutes.detail ?? "" },
    { label: "Median task duration", get: (a) => ({ v: mins(a.median_task_minutes.value), n: a.median_task_minutes.n }), help: a0(d)?.median_task_minutes.detail ?? "" },
    { label: "Failed automatic runs", get: (a) => ({ v: a.failed_runs.value === null ? null : `${a.failed_runs.value}%`, n: a.failed_runs.n }), help: a0(d)?.failed_runs.detail ?? "" },
    { label: "Time running (managed mode)", get: (a) => ({ v: mins(a.run_minutes), n: a.runs }), help: "Total duration of automatic runs" },
    { label: "Handoff success", get: (a) => ({ v: a.handoff_success.value === null ? null : `${a.handoff_success.value}%`, n: a.handoff_success.n }), help: a0(d)?.handoff_success.detail ?? "" },
    { label: "Tasks reopened", get: (a) => ({ v: String(a.reopened_tasks) }), help: "Times a completed task was sent back (recurring quality problems)" },
  ];

  return (
    <div>
      <PageHeader
        title="Analytics"
        subtitle="Measured from tasks, reviews, runs, handoffs and real usage readings. n = how many cases a number is based on; with a small n, treat it as a hint, not a verdict."
        actions={
          <div className="flex items-center gap-2">
            <Tabs value={scope} onChange={setScope} items={[{ value: "project", label: "This project" }, { value: "all", label: "All projects" }]} />
            <Select className="w-32" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option><option value={365}>Last year</option>
            </Select>
          </div>
        }
      />
      {!d ? <p className="p-6 text-xs text-muted">Loading…</p> : (
        <div className="space-y-5 p-6">
          <Card title="Codex and Claude side by side">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-left text-xs text-muted">
                  <th className="pb-2 font-medium">Metric</th>
                  {d.agents.map((a) => <th key={a.agent} className="pb-2 text-right font-medium"><span className="inline-flex items-center gap-1.5"><span className="h-2 w-2 rounded-sm" style={{ background: `var(--chart-${a.agent})` }} />{a.agent === "codex" ? "Codex" : "Claude"}</span></th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={r.label} title={r.help}>
                    <td className="py-1.5">{r.label}</td>
                    {d.agents.map((a) => {
                      const x = r.get(a);
                      return (
                        <td key={a.agent} className="py-1.5 text-right tabular-nums">
                          {x.v === null ? <span className="text-muted">no data</span> : <span className="font-medium">{x.v}</span>}
                          {x.n !== undefined && <span className={cn("ml-1.5 text-[11px]", x.n < 3 ? "text-yellow-500" : "text-muted")}>n={x.n}</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-[11px] text-muted">Hover a row for what it measures. <span className="text-yellow-500">n</span> under 3 is too few to judge.</p>
          </Card>

          <div className="grid grid-cols-2 gap-5">
            <Card title="Tasks completed per day">
              <StackedBars rows={d.completed_by_day} series={AGENTS} xLabel={shortDay} />
            </Card>
            <Card title="Automatic runs per day">
              <StackedBars
                rows={d.runs_by_day}
                series={[
                  { key: "ok", label: "Succeeded", color: "var(--success)" },
                  { key: "failed", label: "Failed or timed out", color: "#ef4444" },
                  { key: "other", label: "Stopped or out of usage", color: "var(--muted)" },
                ]}
                xLabel={shortDay}
              />
            </Card>
          </div>

          <Card
            title="Usage left over time"
            action={<Tabs value={win} onChange={setWin} items={[{ value: "p", label: "5-hour limit" }, { value: "w", label: "Weekly limit" }]} />}
          >
            <PercentLines
              from={now - d.days * 86_400_000}
              to={now}
              gapMs={(win === "p" ? 5 : 24) * 3_600_000}
              series={AGENTS.map((s) => {
                const points = (d.usage[s.key] ?? []).filter((p) => (win === "p" ? p.p : p.w) !== null).map((p) => ({ t: p.t, v: (win === "p" ? p.p : p.w) as number }));
                return { ...s, label: points.length ? s.label : `${s.label} (no readings for this limit)`, points };
              })}
            />
            <p className="mt-1 text-[11px] text-muted">Real readings only (from the tools, agent reports or your manual entries). Usage is per account, so it's the same in every project. Gaps mean no reading, not full usage.</p>
          </Card>

          <Card title="What the agents loaded from Brimtail">
            {d.loaded.length === 0 ? (
              <p className="text-xs text-muted">Nothing recorded yet in this period. Brimtail records the size of every tool result from now on.</p>
            ) : (
              <>
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className="text-left text-xs text-muted">
                      <th className="pb-2 font-medium">Tool</th>
                      <th className="pb-2 text-right font-medium">Calls</th>
                      <th className="pb-2 text-right font-medium">Average per call</th>
                      <th className="pb-2 text-right font-medium">Codex</th>
                      <th className="pb-2 text-right font-medium">Claude</th>
                      <th className="pb-2 text-right font-medium">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {d.loaded.slice(0, 15).map((r) => (
                      <tr key={r.tool}>
                        <td className="py-1.5 font-mono text-xs">{r.tool}</td>
                        <td className="py-1.5 text-right tabular-nums">{r.calls}</td>
                        <td className="py-1.5 text-right tabular-nums">≈{r.avg_tokens.toLocaleString()}</td>
                        <td className="py-1.5 text-right tabular-nums text-muted">≈{r.codex_tokens.toLocaleString()}</td>
                        <td className="py-1.5 text-right tabular-nums text-muted">≈{r.claude_tokens.toLocaleString()}</td>
                        <td className="py-1.5 text-right font-medium tabular-nums">≈{r.approx_tokens.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="mt-2 text-[11px] text-muted">Estimated tokens (characters ÷ 4) of what each Brimtail tool sent back to the agents. It's part of what their runs cost; their own thinking and writing isn't included.</p>
              </>
            )}
          </Card>

          <div className="grid grid-cols-2 gap-5">
            {d.context && (
              <Card title="Context each session starts with">
                <div className="text-3xl font-semibold tabular-nums">≈{d.context.approx_tokens.toLocaleString()} <span className="text-sm font-normal text-muted">tokens</span></div>
                <p className="mt-1 text-xs text-muted">An estimate (characters ÷ 4) of what project_get_context returns, for this project. {d.context.hidden} archived or rejected memories are left out. A large number means agents spend usage just reading in.</p>
              </Card>
            )}
            <Card title="Usage per finished task (automatic runs)">
              {(d.per_task ?? []).length === 0 ? (
                <p className="text-xs text-muted">Shows up once agents finish tasks in automatic runs: the usage of the runs between claiming and finishing each task, per skill. Repeat mistakes are shown next to it, so you can see fresh starts save usage without making them worse.</p>
              ) : (
                <table className="w-full text-xs">
                  <thead className="text-left text-muted"><tr><th className="py-1 font-normal">Skill</th><th className="font-normal">Tasks</th><th className="font-normal">New tokens per task</th><th className="font-normal" title="Read again from the cache: counts for much less of your usage">Re-read (cached)</th><th className="font-normal">Repeat mistakes</th></tr></thead>
                  <tbody>
                    {d.per_task!.map((x) => (
                      <tr key={x.skill}><td className="py-0.5">{x.skill}</td><td>{x.tasks}</td><td>≈{x.avg_tokens.toLocaleString()}</td><td className="text-muted">≈{x.avg_cached.toLocaleString()}</td><td className={x.repeats ? "text-orange-400" : ""}>{x.repeats}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
            <Card title="Not tracked">
              <ul className="space-y-1.5 text-xs">
                {d.not_tracked.map((x) => <li key={x.metric}><b>{x.metric}:</b> <span className="text-muted">{x.why}</span></li>)}
              </ul>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}

const a0 = (d?: Data) => d?.agents[0];
