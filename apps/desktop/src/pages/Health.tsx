// Project Health: a score for the software being built, from a formula shown on the page.
// Unknown metrics are shown as unknown and left out of the total, never guessed.
import { useEffect, useState } from "react";
import { HeartPulse, Play, ShieldCheck } from "lucide-react";
import type { HealthRun, ProjectHealth } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Field, Input, NoProject, PageHeader, cn } from "../components/ui";

const tone = (n: number | null) => (n === null ? "text-muted" : n >= 80 ? "text-emerald-400" : n >= 50 ? "text-yellow-400" : "text-red-400");
const bar = (n: number) => (n >= 80 ? "bg-emerald-500" : n >= 50 ? "bg-yellow-500" : "bg-red-500");

export default function HealthPage() {
  const { project, toast } = useApp();
  const act = useAction();
  const h = useRpc<ProjectHealth & { running: { tests: boolean; audit: boolean } }>(project ? "health.get" : null, { project_id: project?.id }, ["health", "tasks", "artifacts", "snapshots", "memories"]);
  const runs = useRpc<HealthRun[]>(project ? "health.runs" : null, { project_id: project?.id, limit: 15 }, ["health"]);
  const [cmd, setCmd] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => setCmd(h.data?.config.test_command ?? ""), [h.data?.config.test_command]);
  if (!project) return <NoProject />;
  const d = h.data;
  const run = (kind: "tests" | "audit") =>
    act(() => rpc<{ done: boolean }>("health.run", { project_id: project.id, kind })).then((r) => {
      if (r && !r.done) toast(kind === "tests" ? "Tests are running. The result appears here when they finish." : "Audit running…");
      else if (r) toast("Finished", "success");
    });

  return (
    <div>
      <PageHeader
        title="Project Health"
        subtitle="How healthy the software being built is, from real test runs, reviews, tasks, dependency audits and the docs in the folder. Anything Brimtail hasn't measured is shown as unknown and left out of the score."
      />
      <div className="space-y-5 p-6">
        <div className="grid grid-cols-[260px_1fr] gap-5">
          <Card className="flex flex-col items-center justify-center text-center">
            <HeartPulse size={20} className="mb-2 text-muted" />
            <div className={cn("text-6xl font-semibold tabular-nums", tone(d?.score ?? null))}>{d?.score ?? "?"}</div>
            <div className="mt-1 text-xs text-muted">{d?.score === null ? "Unknown: nothing measured yet" : "out of 100"}</div>
            {d && <div className="mt-3 text-[11px] text-muted">Based on {d.metrics.filter((m) => m.score !== null).length} of {d.metrics.length} metrics ({d.known_weight}% of the total weight)</div>}
          </Card>
          <Card title="How the score is made" className="text-xs">
            <p className="mb-3 text-muted">Weighted average of the metrics below that have data: Σ(score × weight) ÷ Σ(weight of known metrics). Click a metric for its formula.</p>
            <div className="space-y-2.5">
              {d?.metrics.map((m) => (
                <div key={m.key}>
                  <button className="flex w-full items-center gap-3 text-left" onClick={() => setOpen(open === m.key ? null : m.key)}>
                    <span className="w-36 shrink-0 font-medium text-fg">{m.label}</span>
                    <span className="w-10 shrink-0 text-muted">{m.weight}%</span>
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-panel-2">{m.score !== null && <div className={cn("h-full rounded-full", bar(m.score))} style={{ width: `${Math.max(2, m.score)}%` }} />}</div>
                    <span className={cn("w-16 shrink-0 text-right font-semibold tabular-nums", tone(m.score))}>{m.score === null ? "unknown" : m.score}</span>
                  </button>
                  <div className="ml-[13.5rem] mt-0.5 text-muted">{m.detail}</div>
                  {open === m.key && <div className="ml-[13.5rem] mt-1 rounded bg-panel-2 px-2 py-1 font-mono text-[11px]">{m.formula}</div>}
                </div>
              ))}
            </div>
          </Card>
        </div>

        <div className="grid grid-cols-2 gap-5">
          <Card title="Checks">
            <Field label="Test command" hint="Runs in PowerShell in the project folder, as you, with the agent time limit. Only you can set it.">
              <div className="flex gap-2">
                <Input className="font-mono" placeholder="e.g. npm test   or   python -m pytest" value={cmd} onChange={(e) => setCmd(e.target.value)} />
                <Button disabled={cmd === (d?.config.test_command ?? "")} onClick={() => act(() => rpc("health.config", { project_id: project.id, patch: { test_command: cmd } }), "Saved")}>Save</Button>
              </div>
            </Field>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="primary" disabled={!d?.config.test_command || d?.running.tests} onClick={() => run("tests")}><Play size={13} /> {d?.running.tests ? "Tests running…" : "Run tests"}</Button>
              <Button disabled={d?.running.audit} onClick={() => run("audit")}><ShieldCheck size={13} /> {d?.running.audit ? "Auditing…" : "Run dependency audit"}</Button>
            </div>
            <p className="mt-2 text-[11px] text-muted">The dependency audit runs <code>npm audit</code> (npm projects only; it asks the npm registry, which is free). Schedule either one on the Scheduled Jobs page.</p>
          </Card>
          <Card title="Other signals (not in the score)">
            <div className="space-y-1.5 text-xs">
              {d?.info.map((i) => (
                <div key={i.label} className="flex items-center gap-2" title={i.detail}>
                  <span className="flex-1">{i.label}</span>
                  <span className="font-semibold tabular-nums">{i.value === null ? <span className="text-muted">unknown</span> : i.label === "Last snapshot" ? fmtTime(String(i.value)) : i.value}</span>
                </div>
              ))}
            </div>
          </Card>
        </div>

        <Card title="Recent runs">
          {(runs.data ?? []).length === 0 ? <p className="text-xs text-muted">No runs yet.</p> : (
            <div className="divide-y divide-line text-xs">
              {runs.data!.map((r) => <RunRow key={r.id} r={r} />)}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

function RunRow({ r }: { r: HealthRun }) {
  const [open, setOpen] = useState(false);
  const s = r.summary as any;
  const summary =
    r.kind === "tests"
      ? s.passed != null ? `${s.passed} passed, ${s.failed ?? 0} failed` : s.reported_by ? (s.note ? String(s.note).slice(0, 120) : `${r.ok ? "passed" : "failed"}, reported by ${s.reported_by}`) : `exit code ${s.exit_code}`
      : s.vulnerabilities ? `${s.vulnerabilities.critical} critical, ${s.vulnerabilities.high} high, ${s.vulnerabilities.moderate} moderate, ${s.vulnerabilities.low} low` : s.error ?? "";
  return (
    <div className="py-1.5">
      <button className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(!open)}>
        <Badge tone={r.ok ? "green" : "red"}>{r.kind === "tests" ? (r.ok ? "passed" : "failed") : r.ok ? "audit" : "audit failed"}</Badge>
        <span className="font-mono text-muted">{r.command}</span>
        <span className="flex-1">{summary}</span>
        <span className="text-muted">{s.reported_by ? "" : `${Math.round(r.duration_ms / 1000)}s · `}{fmtTime(r.created_at)}</span>
      </button>
      {open && <pre className="mt-1 max-h-72 on-dark overflow-auto rounded bg-[#0f0f11] p-2 font-mono text-[11px] text-zinc-300">{r.output_tail || "(no output)"}</pre>}
    </div>
  );
}
