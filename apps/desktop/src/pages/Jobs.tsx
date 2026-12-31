// Scheduled jobs: snapshots, test runs, audits, backups, or a message to an agent, on a timetable.
import { useState } from "react";
import { CalendarClock, Pencil, Play, Plus, Trash2 } from "lucide-react";
import type { JobKind, ScheduledJob } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Field, Input, Modal, NoProject, PageHeader, Select, Textarea, Toggle, cn, ask } from "../components/ui";

const KINDS: { value: JobKind; label: string; help: string }[] = [
  { value: "snapshot", label: "Time Machine snapshot", help: "Copies the project's files and task/memory state." },
  { value: "tests", label: "Run the tests", help: "Runs the test command set on Project Health and records the result." },
  { value: "audit", label: "Dependency audit", help: "npm audit, for the Project Health security score." },
  { value: "backup", label: "Back up the studio database", help: "Same as Settings → Back up now (kept with the daily backups)." },
  { value: "agent_prompt", label: "Message an agent", help: "Sends your message to Codex or Claude. It's woken only if managed mode is on for it, and that uses its usage." },
];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "in 2 h", "in 15 min", or "due now" for a time in the future. */
const fmtNext = (iso: string | null) => {
  if (!iso) return "—";
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 60_000) return "due now";
  const min = Math.round(ms / 60_000);
  const when = new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `in ${min < 60 ? `${min} min` : min < 2880 ? `${Math.round(min / 6) / 10} h` : `${Math.round(min / 1440)} days`} (${when})`;
};

const describe = (j: ScheduledJob) =>
  j.every_minutes
    ? j.every_minutes % 1440 === 0 ? `Every ${j.every_minutes / 1440} day(s)` : j.every_minutes % 60 === 0 ? `Every ${j.every_minutes / 60} hour(s)` : `Every ${j.every_minutes} minutes`
    : `${j.weekdays.length && j.weekdays.length < 7 ? j.weekdays.map((d) => DAYS[d]).join(", ") : "Daily"} at ${j.at_time}`;

export default function JobsPage() {
  const { project } = useApp();
  const act = useAction();
  const jobs = useRpc<ScheduledJob[]>(project ? "jobs.list" : null, { project_id: project?.id }, ["jobs"]);
  const [edit, setEdit] = useState<ScheduledJob | "new" | null>(null);
  if (!project) return <NoProject />;
  return (
    <div>
      <PageHeader
        title="Scheduled Jobs"
        subtitle="Things Brimtail does for this project on a timetable, while the app is open. Nothing runs during an emergency stop, and a job missed while Brimtail was closed runs once when it opens."
        actions={<Button variant="primary" onClick={() => setEdit("new")}><Plus size={14} /> New job</Button>}
      />
      <div className="space-y-3 p-6">
        {(jobs.data ?? []).length === 0 && <Empty icon={<CalendarClock size={22} />} title="No scheduled jobs">For example: a snapshot every 2 hours, the tests every night at 02:00, or a weekday-morning message asking an agent to report progress.</Empty>}
        {jobs.data?.map((j) => (
          <Card key={j.id} className={cn(!j.enabled && "opacity-60")}>
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{j.name}</span>
                  <Badge>{KINDS.find((k) => k.value === j.kind)?.label}</Badge>
                  {j.agent && <Badge tone={j.agent}>{j.agent}</Badge>}
                  {!j.enabled && <Badge tone="gray">Paused</Badge>}
                  {j.last_status && <Badge tone={j.last_status === "ok" ? "green" : j.last_status === "failed" ? "red" : "yellow"}>Last run: {j.last_status}</Badge>}
                </div>
                <div className="mt-1 text-xs text-muted">
                  {describe(j)} · next {j.enabled ? fmtNext(j.next_run_at) : "paused"}
                  {j.last_run_at && ` · last ran ${fmtTime(j.last_run_at)}`}
                </div>
                {j.prompt && <p className="mt-1.5 line-clamp-2 text-xs">“{j.prompt}”</p>}
                {j.last_output && <p className="mt-1.5 rounded bg-panel-2 px-2 py-1 font-mono text-[11px] text-muted">{j.last_output}</p>}
              </div>
              <Toggle checked={j.enabled} onChange={(v) => act(() => rpc("jobs.update", { project_id: project.id, id: j.id, patch: { enabled: v } }))} />
              <Button size="sm" variant="ghost" title="Run now" onClick={() => act(() => rpc("jobs.run", { project_id: project.id, id: j.id }), "Ran the job")}><Play size={13} /></Button>
              <Button size="sm" variant="ghost" title="Edit" onClick={() => setEdit(j)}><Pencil size={13} /></Button>
              <Button size="sm" variant="ghost" title="Delete" onClick={async () => (await ask(`Delete the job "${j.name}"?`)) && act(() => rpc("jobs.delete", { project_id: project.id, id: j.id }), "Job deleted")}><Trash2 size={13} /></Button>
            </div>
          </Card>
        ))}
      </div>
      {edit && <JobModal job={edit === "new" ? null : edit} onClose={() => setEdit(null)} />}
    </div>
  );
}

function JobModal({ job, onClose }: { job: ScheduledJob | null; onClose: () => void }) {
  const { project } = useApp();
  const act = useAction();
  const [f, setF] = useState({
    name: job?.name ?? "",
    kind: (job?.kind ?? "snapshot") as JobKind,
    mode: job?.at_time ? "daily" : "every",
    every: job?.every_minutes ?? 120,
    unit: job?.every_minutes && job.every_minutes % 60 === 0 ? "hours" : "minutes",
    at: job?.at_time ?? "02:00",
    weekdays: job?.weekdays ?? [],
    agent: job?.agent ?? "codex",
    prompt: job?.prompt ?? "",
  });
  const minutes = f.unit === "hours" ? Math.round(Number(f.every) * 60) : Math.round(Number(f.every));
  const body = {
    name: f.name,
    every_minutes: f.mode === "every" ? minutes : null,
    at_time: f.mode === "daily" ? f.at : null,
    weekdays: f.mode === "daily" ? f.weekdays : [],
    agent: f.kind === "agent_prompt" ? f.agent : null,
    prompt: f.kind === "agent_prompt" ? f.prompt : "",
  };
  const save = () =>
    act(() => (job ? rpc("jobs.update", { project_id: project!.id, id: job.id, patch: body }) : rpc("jobs.create", { project_id: project!.id, job: { ...body, kind: f.kind } })), job ? "Job saved" : "Job scheduled").then((r) => r && onClose());
  return (
    <Modal open onClose={onClose} title={job ? "Edit job" : "New scheduled job"} footer={<Button variant="primary" onClick={save} disabled={!f.name.trim()}>{job ? "Save" : "Schedule"}</Button>}>
      <div className="space-y-3">
        <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Nightly tests" /></Field>
        <Field label="What it does" hint={KINDS.find((k) => k.value === f.kind)?.help}>
          <Select value={f.kind} disabled={!!job} onChange={(e) => setF({ ...f, kind: e.target.value as JobKind })}>{KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}</Select>
        </Field>
        {f.kind === "agent_prompt" && (
          <>
            <Field label="Agent"><Select value={f.agent} onChange={(e) => setF({ ...f, agent: e.target.value as any })}><option value="codex">Codex</option><option value="claude">Claude</option></Select></Field>
            <Field label="Message"><Textarea value={f.prompt} onChange={(e) => setF({ ...f, prompt: e.target.value })} placeholder="e.g. Run the tests, fix anything failing, and post a short progress summary." /></Field>
          </>
        )}
        <Field label="When">
          <Select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}><option value="every">Repeat every…</option><option value="daily">At a time of day</option></Select>
        </Field>
        {f.mode === "every" ? (
          <div className="flex gap-2">
            <Input type="number" min={1} className="w-28" value={f.every} onChange={(e) => setF({ ...f, every: Number(e.target.value) })} />
            <Select className="w-32" value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })}><option value="minutes">minutes</option><option value="hours">hours</option></Select>
            <span className="self-center text-xs text-muted">(at least 15 minutes)</span>
          </div>
        ) : (
          <div className="space-y-2">
            <Input type="time" className="w-32" value={f.at} onChange={(e) => setF({ ...f, at: e.target.value })} />
            <div className="flex flex-wrap gap-1">
              {DAYS.map((d, i) => (
                <button key={d} type="button" onClick={() => setF({ ...f, weekdays: f.weekdays.includes(i) ? f.weekdays.filter((x) => x !== i) : [...f.weekdays, i].sort() })} className={cn("rounded-md border px-2 py-1 text-xs", f.weekdays.includes(i) ? "border-accent bg-accent/15 text-fg" : "border-line text-muted")}>{d}</button>
              ))}
              <span className="self-center pl-1 text-[11px] text-muted">{f.weekdays.length ? "" : "No days picked = every day"}</span>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
