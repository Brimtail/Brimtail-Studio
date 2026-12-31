import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2, X } from "lucide-react";
import type { AcceptanceCriterion, AgentId, ReviewFinding, Scorecard, SkillArea, Task, TaskEvent, TaskPriority, TaskStatus } from "@brimtail/shared-types";
import { SKILL_AREAS, TASK_PRIORITIES, TASK_STATUSES } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { OpenWork } from "../components/OpenWork";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, Field, Input, Modal, NoProject, PageHeader, Select, Tabs, Textarea, agentTone, cn, statusTone, ask } from "../components/ui";

const BOARD: TaskStatus[] = ["backlog", "planned", "assigned", "in_progress", "blocked", "under_review", "testing", "completed"];

/** The simple board: 4 columns, each holding several detailed statuses (shown on the cards). Dropping a card sets the column's main status. */
const LANES: { title: string; statuses: TaskStatus[]; drop: TaskStatus }[] = [
  { title: "To do", statuses: ["backlog", "planned", "assigned"], drop: "planned" },
  { title: "In progress", statuses: ["in_progress", "blocked", "testing"], drop: "in_progress" },
  { title: "Review", statuses: ["under_review"], drop: "under_review" },
  { title: "Done", statuses: ["completed", "failed", "cancelled"], drop: "completed" },
];
const PRIORITY_TONE: Record<string, string> = { critical: "red", high: "orange", medium: "blue", low: "gray" };

export default function TasksPage() {
  const { project, pageArg } = useApp();
  const act = useAction();
  const [view, setView] = useState<"board" | "list" | "roadmap">("board");
  const [agent, setAgent] = useState("");
  const [open, setOpen] = useState<string | "new" | null>(pageArg === "new" ? "new" : null);
  const [panel, setPanel] = useState<string | null>(pageArg && pageArg.startsWith("tsk_") ? pageArg : null);
  const [detailed, setDetailed] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  const tasks = useRpc<Task[]>(project ? "tasks.list" : null, { project_id: project?.id, agent: agent || undefined }, ["tasks"]);
  if (!project) return <NoProject />;
  const all = tasks.data ?? [];

  const move = (t: Task, status: TaskStatus) => {
    if (status === t.status) return;
    if (status === "completed") return setOpen(t.id);
    act(() => rpc("tasks.update", { project_id: project.id, id: t.id, patch: { status } }));
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Task Manager"
        subtitle="Tasks complete only when their acceptance criteria are met, unless you override."
        actions={
          <>
            <Select className="w-36" value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">All agents</option>
              <option value="codex">Codex</option>
              <option value="claude">Claude</option>
            </Select>
            {view === "board" && (
              <Button size="sm" variant="ghost" onClick={() => setDetailed(!detailed)} title="Switch between 4 columns and one column per detailed status">
                {detailed ? "4 columns" : "All status columns"}
              </Button>
            )}
            <Tabs value={view} onChange={setView} items={[{ value: "board", label: "Board" }, { value: "list", label: "List" }, { value: "roadmap", label: "Roadmap" }]} />
            <Button variant="primary" onClick={() => setOpen("new")}><Plus size={14} /> New task</Button>
          </>
        }
      />
      {view === "board" && !detailed && (
        <div className="flex min-h-0 flex-1">
          <div className="grid min-h-0 flex-1 grid-cols-4 gap-3 p-4">
            {LANES.map((lane) => {
              let col = all.filter((t) => lane.statuses.includes(t.status));
              const isDone = lane.title === "Done";
              if (isDone) col = [...col].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
              const shown = isDone && !showAllDone ? col.slice(0, 8) : col;
              return (
                <div
                  key={lane.title}
                  className="flex min-h-0 flex-col rounded-lg border border-line bg-panel/60"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    const t = all.find((x) => x.id === e.dataTransfer.getData("task"));
                    if (t && !lane.statuses.includes(t.status)) move(t, lane.drop);
                  }}
                >
                  <div className="flex h-9 items-center justify-between border-b border-line px-3">
                    <span className="text-xs font-semibold">{lane.title}</span>
                    <span className="text-[11px] tabular-nums text-muted">{col.length}</span>
                  </div>
                  <div className="flex-1 space-y-2 overflow-y-auto p-2">
                    {shown.map((t) => <TaskCard key={t.id} t={t} showStatus active={panel === t.id} onClick={() => setPanel(t.id)} />)}
                    {isDone && col.length > 8 && (
                      <button className="flex w-full items-center justify-center gap-1 py-1 text-[11px] text-muted hover:text-fg" onClick={() => setShowAllDone(!showAllDone)}>
                        {showAllDone ? <><ChevronDown size={12} /> Show only the latest 8</> : <><ChevronRight size={12} /> Show all {col.length}</>}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {panel && <TaskPanel key={panel} id={panel} onClose={() => setPanel(null)} onEdit={() => setOpen(panel)} onOpen={setPanel} />}
        </div>
      )}
      {view === "board" && detailed && (
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
          {BOARD.map((st) => {
            const col = all.filter((t) => t.status === st);
            return (
              <div
                key={st}
                className="flex w-64 shrink-0 flex-col rounded-lg border border-line bg-panel/60"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  const t = all.find((x) => x.id === e.dataTransfer.getData("task"));
                  if (t) move(t, st);
                }}
              >
                <div className="flex items-center justify-between px-3 h-9 border-b border-line">
                  <span className="text-xs font-semibold">{label(st)}</span>
                  <span className="text-[11px] text-muted tabular-nums">{col.length}</span>
                </div>
                <div className="flex-1 space-y-2 overflow-y-auto p-2">
                  {col.map((t) => <TaskCard key={t.id} t={t} onClick={() => setOpen(t.id)} />)}
                </div>
              </div>
            );
          })}
          <div className="w-64 shrink-0 space-y-2 opacity-70">
            {(["failed", "cancelled"] as TaskStatus[]).map((st) => (
              <div key={st} className="rounded-lg border border-line bg-panel/60" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const t = all.find((x) => x.id === e.dataTransfer.getData("task")); if (t) move(t, st); }}>
                <div className="flex justify-between px-3 h-9 items-center border-b border-line text-xs font-semibold">{label(st)}<span className="text-muted">{all.filter((t) => t.status === st).length}</span></div>
                <div className="space-y-2 p-2">{all.filter((t) => t.status === st).map((t) => <TaskCard key={t.id} t={t} onClick={() => setOpen(t.id)} />)}</div>
              </div>
            ))}
          </div>
        </div>
      )}
      {view === "list" && (
        <div className="p-4">
          {all.length === 0 ? <Empty title="No tasks yet" /> : (
            <table className="w-full text-[13px]">
              <thead className="text-left text-[11px] uppercase tracking-wide text-muted">
                <tr className="border-b border-line">{["Title", "Status", "Priority", "Agent", "Criteria", "Progress", "Updated"].map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {all.map((t) => (
                  <tr key={t.id} className="cursor-pointer border-b border-line hover:bg-hover/50" onClick={() => setOpen(t.id)}>
                    <td className="px-2 py-2 font-medium">{t.title}</td>
                    <td className="px-2"><span className="flex flex-wrap gap-1"><Badge tone={statusTone(t.status)}>{label(t.status)}</Badge><ReviewBadge t={t} /></span></td>
                    <td className="px-2"><Badge tone={PRIORITY_TONE[t.priority]}>{t.priority}</Badge></td>
                    <td className="px-2">{t.assigned_agent ? <Badge tone={agentTone(t.assigned_agent)}>{t.owner_name ?? t.assigned_agent}</Badge> : <span className="text-muted">—</span>}</td>
                    <td className="px-2 tabular-nums text-muted">{t.acceptance_criteria.filter((c) => c.done).length}/{t.acceptance_criteria.length}</td>
                    <td className="px-2 tabular-nums">{t.progress_pct}%</td>
                    <td className="px-2 text-muted">{fmtTime(t.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {view === "roadmap" && <Roadmap tasks={all} onOpen={setOpen} />}
      {open && <TaskModal key={open} id={open} onClose={() => setOpen(null)} tasks={all} />}
    </div>
  );
}

function TaskCard({ t, onClick, showStatus = false, active = false }: { t: Task; onClick: () => void; showStatus?: boolean; active?: boolean }) {
  const done = t.acceptance_criteria.filter((c) => c.done).length;
  return (
    <div draggable onDragStart={(e) => e.dataTransfer.setData("task", t.id)} onClick={onClick} className={cn("cursor-pointer rounded-md border bg-panel p-2.5 transition-colors hover:border-accent/50", active ? "border-accent" : "border-line")}>
      <div className="text-[13px] font-medium leading-snug">{t.title}</div>
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {showStatus && <Badge tone={statusTone(t.status)}>{label(t.status)}</Badge>}
        <Badge tone={PRIORITY_TONE[t.priority]}>{t.priority}</Badge>
        {t.assigned_agent && <Badge tone={agentTone(t.assigned_agent)}>{t.owner_name ?? t.assigned_agent}</Badge>}
        {t.acceptance_criteria.length > 0 && <span className="text-[11px] text-muted tabular-nums">✓ {done}/{t.acceptance_criteria.length}</span>}
        {t.depends_on.length > 0 && <span className="text-[11px] text-muted">⛓ {t.depends_on.length}</span>}
        <ReviewBadge t={t} />
      </div>
      {t.progress_pct > 0 && t.status !== "completed" && <div className="mt-2 h-1 overflow-hidden rounded bg-hover"><div className="h-full bg-accent" style={{ width: `${t.progress_pct}%` }} /></div>}
    </div>
  );
}

/** Latest review result. "Review requested" isn't shown while the task already sits in Under review. */
function ReviewBadge({ t }: { t: Task }) {
  const handed = t.handed_off_from && t.status !== "completed" ? (
    <Badge tone="yellow" key="h">
      <span title={`Started by ${t.handed_off_from}, then handed over. ${t.handed_off_from} reviews it when it's done.`}>Handed over by {t.handed_off_from}</span>
    </Badge>
  ) : null;
  const r = t.last_review;
  if (!r) return handed;
  const review =
    r.verdict === "approved" ? (
      <Badge tone="green">✓ Approved{r.by !== "user" ? ` by ${r.by}` : ""}</Badge>
    ) : r.verdict === "changes_requested" ? (
      <Badge tone="orange">Changes requested</Badge>
    ) : t.status === "under_review" ? null : (
      <Badge tone="purple">Review requested</Badge>
    );
  return (
    <>
      {handed}
      {review}
    </>
  );
}

function Roadmap({ tasks, onOpen }: { tasks: Task[]; onOpen: (id: string) => void }) {
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const k = t.milestone || "No milestone";
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  if (!tasks.length) return <Empty title="No tasks yet">Give tasks a milestone and target date to build a roadmap.</Empty>;
  return (
    <div className="space-y-5 p-6">
      {[...groups.entries()].map(([m, ts]) => {
        const done = ts.filter((t) => t.status === "completed").length;
        return (
          <div key={m}>
            <div className="mb-2 flex items-center gap-3">
              <h3 className="font-semibold">{m}</h3>
              <div className="h-1.5 w-48 overflow-hidden rounded bg-hover"><div className="h-full bg-emerald-500" style={{ width: `${(done / ts.length) * 100}%` }} /></div>
              <span className="text-xs text-muted">{done}/{ts.length} done</span>
            </div>
            <div className="space-y-1">
              {ts.sort((a, b) => (a.target_date ?? "9").localeCompare(b.target_date ?? "9")).map((t) => (
                <button key={t.id} onClick={() => onOpen(t.id)} className="flex w-full items-center gap-3 rounded-md border border-line bg-panel px-3 py-2 text-left hover:bg-hover/50">
                  <Badge tone={statusTone(t.status)}>{label(t.status)}</Badge>
                  <span className="flex-1 truncate">{t.title}</span>
                  <span className="text-xs text-muted">{t.start_date ?? "?"} → {t.target_date ?? "?"}</span>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const blank = { title: "", description: "", priority: "medium" as TaskPriority, status: "backlog" as TaskStatus, assigned_agent: "" as AgentId | "", criteria: [] as AcceptanceCriterion[], related_files: "", depends_on: [] as string[], milestone: "", skill_area: "" as SkillArea | "", start_date: "", target_date: "", progress: "", progress_pct: 0 };

/** You review a task yourself (e.g. while the other agent is away). */
function YourReview({ id, onDone }: { id: string; onDone?: () => void }) {
  const { project } = useApp();
  const act = useAction();
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async (verdict: "approved" | "changes_requested") => {
    setBusy(true);
    const r = await act(() => rpc("tasks.review", { project_id: project!.id, id, verdict, notes: notes.trim() }), verdict === "approved" ? "Approved: task completed" : "Changes requested");
    setBusy(false);
    if (r) onDone?.();
  };
  return (
    <div className="space-y-2 rounded-md border border-accent/50 bg-accent/5 p-3">
      <div className="flex items-center justify-between text-xs font-semibold">Your review <OpenWork taskId={id} /></div>
      <Textarea className="min-h-14" placeholder="What should change? (needed for Request changes)" value={notes} onChange={(e) => setNotes(e.target.value)} />
      <div className="flex gap-2">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => send("approved")}>Approve</Button>
        <Button size="sm" variant="outline" disabled={busy || !notes.trim()} onClick={() => send("changes_requested")}>Request changes</Button>
      </div>
      <p className="text-[11px] text-muted">Approve completes the task. Request changes sends your notes to the agent who did it.</p>
    </div>
  );
}

function TaskModal({ id, onClose, tasks }: { id: string; onClose: () => void; tasks: Task[] }) {
  const { project } = useApp();
  const act = useAction();
  const isNew = id === "new";
  const detail = useRpc<{ task: Task; events: TaskEvent[] }>(isNew ? null : "tasks.get", { project_id: project!.id, id }, ["tasks"]);
  const [f, setF] = useState(blank);
  const [newCrit, setNewCrit] = useState("");
  const [summary, setSummary] = useState("");

  useEffect(() => {
    const t = detail.data?.task;
    if (!t) return;
    setF({ title: t.title, description: t.description, priority: t.priority, status: t.status, assigned_agent: t.assigned_agent ?? "", criteria: t.acceptance_criteria, related_files: t.related_files.join("\n"), depends_on: t.depends_on, milestone: t.milestone ?? "", skill_area: t.skill_area ?? "", start_date: t.start_date ?? "", target_date: t.target_date ?? "", progress: t.progress, progress_pct: t.progress_pct });
  }, [detail.data?.task?.updated_at]);

  const payload = () => ({
    title: f.title,
    description: f.description,
    priority: f.priority,
    assigned_agent: f.assigned_agent || null,
    acceptance_criteria: f.criteria,
    related_files: f.related_files.split("\n").map((x) => x.trim()).filter(Boolean),
    depends_on: f.depends_on,
    milestone: f.milestone || null,
    skill_area: f.skill_area || null,
    start_date: f.start_date || null,
    target_date: f.target_date || null,
  });
  const t = detail.data?.task;
  const allMet = f.criteria.length > 0 && f.criteria.every((c) => c.done);

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={isNew ? "New task" : "Task"}
      footer={
        <>
          {!isNew && <Button variant="ghost" className="mr-auto text-red-400" onClick={async () => (await ask("Delete this task permanently?")) && act(() => rpc("tasks.delete", { project_id: project!.id, id }), "Task deleted").then(onClose)}><Trash2 size={13} /> Delete</Button>}
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            disabled={!f.title.trim()}
            onClick={async () => {
              const r = isNew
                ? await act(() => rpc("tasks.create", { project_id: project!.id, input: { ...payload(), status: f.status } }), "Task created")
                : await act(() => rpc("tasks.update", { project_id: project!.id, id, patch: { ...payload(), status: f.status === "completed" ? undefined : f.status, progress: f.progress, progress_pct: f.progress_pct } }), "Saved");
              if (r) onClose();
            }}
          >
            {isNew ? "Create" : "Save"}
          </Button>
        </>
      }
    >
      <Field label="Title"><Input autoFocus value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Status">
          <Select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as TaskStatus })}>
            {TASK_STATUSES.filter((s) => s !== "completed" || t?.status === "completed").map((s) => <option key={s} value={s}>{label(s)}</option>)}
          </Select>
        </Field>
        <Field label="Priority"><Select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value as TaskPriority })}>{TASK_PRIORITIES.map((p) => <option key={p} value={p}>{label(p)}</option>)}</Select></Field>
        <Field label="Assigned agent">
          <Select value={f.assigned_agent} onChange={(e) => setF({ ...f, assigned_agent: e.target.value as AgentId })}>
            <option value="">Unassigned</option><option value="codex">Codex</option><option value="claude">Claude</option>
          </Select>
        </Field>
      </div>
      <Field label="Description"><Textarea value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      <Field label="Acceptance criteria">
        <div className="space-y-1 rounded-md border border-line p-2">
          {f.criteria.map((c, i) => (
            <div key={i} className="group flex items-center gap-2">
              <input type="checkbox" className="accent-[var(--accent)]" checked={c.done} onChange={(e) => setF({ ...f, criteria: f.criteria.map((x, j) => (j === i ? { ...x, done: e.target.checked } : x)) })} />
              <span className={cn("flex-1 text-[13px]", c.done && "text-muted line-through")}>{c.text}</span>
              <button className="text-xs text-muted opacity-0 group-hover:opacity-100" onClick={() => setF({ ...f, criteria: f.criteria.filter((_, j) => j !== i) })}>remove</button>
            </div>
          ))}
          <div className="flex gap-2">
            <Input placeholder="Add a criterion and press Enter" value={newCrit} onChange={(e) => setNewCrit(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && newCrit.trim()) { setF({ ...f, criteria: [...f.criteria, { text: newCrit.trim(), done: false }] }); setNewCrit(""); } }} />
          </div>
        </div>
      </Field>
      <div className="grid grid-cols-4 gap-3">
        <Field label="Milestone"><Input value={f.milestone} onChange={(e) => setF({ ...f, milestone: e.target.value })} /></Field>
        <Field label="Kind of work">
          <Select value={f.skill_area} onChange={(e) => setF({ ...f, skill_area: e.target.value as SkillArea })}>
            <option value="">Not set</option>
            {SKILL_AREAS.map((a) => <option key={a} value={a}>{label(a)}</option>)}
          </Select>
        </Field>
        <Field label="Start"><Input type="date" value={f.start_date} onChange={(e) => setF({ ...f, start_date: e.target.value })} /></Field>
        <Field label="Target"><Input type="date" value={f.target_date} onChange={(e) => setF({ ...f, target_date: e.target.value })} /></Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Related files (one per line)"><Textarea className="min-h-16 font-mono text-xs" value={f.related_files} onChange={(e) => setF({ ...f, related_files: e.target.value })} /></Field>
        <Field label="Depends on">
          <select multiple className="h-24 w-full rounded-md border border-line bg-panel-2 p-1 text-xs" value={f.depends_on} onChange={(e) => setF({ ...f, depends_on: [...e.target.selectedOptions].map((o) => o.value) })}>
            {tasks.filter((x) => x.id !== id).map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
          </select>
        </Field>
      </div>
      {!isNew && (
        <>
          <div className="grid grid-cols-[1fr_120px] gap-3">
            <Field label="Progress notes"><Textarea className="min-h-16" value={f.progress} onChange={(e) => setF({ ...f, progress: e.target.value })} /></Field>
            <Field label="Progress %"><Input type="number" min={0} max={100} value={f.progress_pct} onChange={(e) => setF({ ...f, progress_pct: Number(e.target.value) })} /></Field>
          </div>
          {t?.status === "completed" && (
            <div className="flex items-center gap-3 rounded-md border border-line p-3">
              <span className="flex-1 text-xs text-muted">
                This task is completed{t.last_review?.verdict === "changes_requested" ? ", but its last review asked for changes" : ""}. Reopen it to let its agent pick it up again.
              </span>
              <Button size="sm" onClick={() => act(() => rpc("tasks.update", { project_id: project!.id, id, patch: { status: "in_progress" } }), "Task reopened").then((r) => r && onClose())}>
                Reopen task
              </Button>
            </div>
          )}
          {t?.status === "under_review" && <YourReview id={id} onDone={onClose} />}
          {t && t.status !== "completed" && t.status !== "under_review" && (
            <div className="rounded-md border border-line p-3 space-y-2">
              <div className="text-xs font-semibold">Complete task</div>
              <Input placeholder="Completion summary" value={summary} onChange={(e) => setSummary(e.target.value)} />
              <div className="flex gap-2">
                <Button size="sm" variant="primary" disabled={!allMet} onClick={async () => {
                  await rpc("tasks.update", { project_id: project!.id, id, patch: { acceptance_criteria: f.criteria } });
                  act(() => rpc("tasks.complete", { project_id: project!.id, id, summary }), "Task completed").then((r) => r && onClose());
                }}>Complete (criteria met)</Button>
                <Button size="sm" variant="outline" onClick={async () => (await ask("Override: mark completed even though acceptance criteria are not all met? This is recorded.")) && act(() => rpc("tasks.complete", { project_id: project!.id, id, summary, override: true }), "Completed with override").then((r) => r && onClose())}>Override and complete</Button>
              </div>
              {!allMet && <p className="text-[11px] text-muted">Check every acceptance criterion to complete normally.</p>}
            </div>
          )}
          {t?.completion_override && <Badge tone="yellow">Completed with user override</Badge>}
          {t && <ReviewAndScore task={t} />}
          <div>
            <div className="mb-1 text-xs font-semibold text-muted">History & reviews</div>
            <div className="space-y-1">
              {(detail.data?.events ?? []).map((e) => (
                <div key={e.id} className="flex items-start gap-2 text-xs">
                  <span className="w-20 shrink-0 text-muted">{fmtTime(e.created_at)}</span>
                  <Badge tone={agentTone(e.actor)}>{e.actor_name ?? e.actor}</Badge>
                  <span className="font-medium">{e.kind}</span>
                  <span className="truncate text-muted">{Object.entries(e.details).filter(([k, v]) => v !== undefined && v !== "" && k !== "fingerprints").map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(" · ")}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}

const SEV_TONE: Record<string, string> = { blocking: "red", major: "orange", minor: "yellow", nit: "gray" };
const FIND_TONE: Record<string, string> = { open: "red", fixed: "blue", disputed: "purple", resolved: "green" };

/** Review findings (and how the author answered each) plus, once done, the evidence-based score. */
function ReviewAndScore({ task }: { task: Task }) {
  const { project } = useApp();
  const r = useRpc<{ scorecard: Scorecard | null; findings: ReviewFinding[] }>("team.task_score", { project_id: project!.id, task_id: task.id }, ["tasks", "team"]);
  const findings = r.data?.findings ?? [];
  const card = r.data?.scorecard;
  if (!findings.length && !card) return null;
  return (
    <div className="space-y-2 rounded-md border border-line p-3">
      {findings.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-semibold">Review findings</div>
          <div className="space-y-1.5">
            {findings.map((f) => (
              <div key={f.id} className="text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  {f.unverified ? <Badge><span title="The reviewer couldn't check this. It isn't a fault, so it doesn't count against anyone.">not checked</span></Badge> : <Badge tone={SEV_TONE[f.severity]}>{f.severity}</Badge>}
                  <span className="font-medium">{f.title}</span>
                  {f.file && <span className="font-mono text-[11px] text-muted">{f.file}{f.line ? `:${f.line}` : ""}</span>}
                  <span className="flex-1" />
                  <Badge tone={FIND_TONE[f.status]}>{f.status}</Badge>
                  <span className="text-[11px] text-muted">by {f.reviewer}</span>
                </div>
                {f.details && <div className="ml-1 mt-0.5 text-muted">{f.details}</div>}
                {f.proposed_fix && <div className="ml-1 text-muted">Suggested fix: {f.proposed_fix}</div>}
                {f.response && <div className="ml-1 text-muted">Author: {f.response}</div>}
              </div>
            ))}
          </div>
        </div>
      )}
      {card && (
        <div className="text-xs">
          <div className="mb-1 font-semibold">
            Score: <span className={card.score >= 85 ? "text-emerald-400" : card.score >= 60 ? "text-yellow-400" : "text-red-400"}>{card.score}</span>
            <span className="font-normal text-muted"> /100 for {card.agent_id}, from evidence</span>
          </div>
          {card.breakdown.length === 0 ? (
            <div className="text-muted">No deductions: approved without extra rounds, no findings, never reopened.</div>
          ) : (
            card.breakdown.map((b, i) => <div key={i}>{b.points} · {b.reason}</div>)
          )}
          {card.self_rating !== null && <div className="mt-1 text-muted">The agent rated itself {card.self_rating}/10 before review.</div>}
        </div>
      )}
    </div>
  );
}

interface TaskDetail {
  task: Task;
  events: TaskEvent[];
  memories: { id: string; title: string; category: string; verification: string }[];
  tests: { id: string; title: string; verification: string; updated_at: string }[];
  messages: { id: string; sender: string; sender_name?: string | null; recipient: string | null; kind: string; body: string; created_at: string }[];
  deps: { id: string; title: string; status: TaskStatus }[];
  reviewer: string | null;
}

/** The side panel: everything about one task in one place. Editing still happens in the task window. */
function TaskPanel({ id, onClose, onEdit, onOpen }: { id: string; onClose: () => void; onEdit: () => void; onOpen: (id: string) => void }) {
  const { project, go } = useApp();
  const d = useRpc<TaskDetail>("tasks.detail", { project_id: project!.id, id }, ["tasks", "messages", "memories", "team"]);
  const [tab, setTab] = useState<"overview" | "discussion" | "history">("overview");
  const t = d.data?.task;
  if (!t) return <div className="w-[420px] shrink-0 border-l border-line p-4 text-xs text-muted">{d.error ?? "Loading…"}</div>;
  const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
    <div>
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</div>
      {children}
    </div>
  );
  return (
    <aside className="flex w-[420px] shrink-0 flex-col border-l border-line bg-panel/40">
      <div className="flex items-start gap-2 border-b border-line p-3">
        <div className="min-w-0 flex-1">
          <div className="font-semibold leading-snug">{t.title}</div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            <Badge tone={statusTone(t.status)}>{label(t.status)}</Badge>
            <Badge tone={PRIORITY_TONE[t.priority]}>{t.priority}</Badge>
            {t.assigned_agent && <Badge tone={agentTone(t.assigned_agent)}>{t.owner_name ?? t.assigned_agent}</Badge>}
            {t.skill_area && <Badge>{label(t.skill_area)}</Badge>}
            <ReviewBadge t={t} />
          </div>
        </div>
        <Button size="sm" variant="ghost" onClick={onEdit} title="Edit, complete or delete"><Pencil size={12} /> Edit</Button>
        <Button size="sm" variant="ghost" onClick={onClose} title="Close"><X size={13} /></Button>
      </div>
      <div className="border-b border-line px-3 py-2">
        <Tabs value={tab} onChange={setTab} items={[{ value: "overview", label: "Overview" }, { value: "discussion", label: `Discussion (${d.data!.messages.length})` }, { value: "history", label: `History (${d.data!.events.length})` }]} />
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        {tab === "overview" && (
          <>
            {t.status === "under_review" && <YourReview id={t.id} />}
            <div className="grid grid-cols-2 gap-2">
              <div><span className="text-muted">Assigned: </span>{t.assigned_agent ?? "nobody"}</div>
              <div><span className="text-muted">Reviewer: </span>{d.data!.reviewer ?? "—"}</div>
              {t.handed_off_from && <div className="col-span-2"><span className="text-muted">Handed over by: </span>{t.handed_off_from} (reviews it when it's done)</div>}
              {t.milestone && <div className="col-span-2"><span className="text-muted">Milestone: </span>{t.milestone}</div>}
              <div><span className="text-muted">Progress: </span>{t.progress_pct}%</div>
              <div><span className="text-muted">Updated: </span>{fmtTime(t.updated_at)}</div>
            </div>
            {t.description && <Section title="Requirements"><p className="whitespace-pre-wrap">{t.description}</p></Section>}
            <Section title={`Acceptance criteria (${t.acceptance_criteria.filter((c) => c.done).length}/${t.acceptance_criteria.length})`}>
              {t.acceptance_criteria.length === 0 ? <div className="text-muted">None set</div> : (
                <ul className="space-y-0.5">{t.acceptance_criteria.map((c, i) => <li key={i} className={c.done ? "" : "text-muted"}>{c.done ? "✓" : "○"} {c.text}</li>)}</ul>
              )}
            </Section>
            {t.progress && <Section title="Latest progress note"><p className="whitespace-pre-wrap">{t.progress}</p></Section>}
            <Section title={`Files (${t.related_files.length})`}>
              {t.related_files.length === 0 ? <div className="text-muted">None listed</div> : <ul className="font-mono text-[11px]">{t.related_files.map((f) => <li key={f}>{f}</li>)}</ul>}
            </Section>
            {d.data!.deps.length > 0 && (
              <Section title="Depends on">
                <ul>{d.data!.deps.map((x) => <li key={x.id}><button className="hover:underline" onClick={() => onOpen(x.id)}>{x.title}</button> <Badge tone={statusTone(x.status)}>{label(x.status)}</Badge></li>)}</ul>
              </Section>
            )}
            <Section title={`Test results (${d.data!.tests.length})`}>
              {d.data!.tests.length === 0 ? <div className="text-muted">No test-result memory mentions this task or its files yet</div> : (
                <ul className="space-y-0.5">{d.data!.tests.map((m) => <li key={m.id}><button className="hover:underline" onClick={() => go("memory", m.id)}>{m.title}</button> <Badge tone={statusTone(m.verification)}>{m.verification}</Badge></li>)}</ul>
              )}
            </Section>
            <Section title={`Linked memories (${d.data!.memories.length})`}>
              {d.data!.memories.length === 0 ? <div className="text-muted">None linked</div> : (
                <ul className="space-y-0.5">{d.data!.memories.map((m) => <li key={m.id}><button className="hover:underline" onClick={() => go("memory", m.id)}>{m.title}</button> <span className="text-muted">· {label(m.category)}</span></li>)}</ul>
              )}
            </Section>
            <ReviewAndScore task={t} />
          </>
        )}
        {tab === "discussion" && (
          d.data!.messages.length === 0 ? <div className="text-muted">No messages about this task yet (review requests, results and handoffs that name it show up here).</div> : (
            <ul className="space-y-2">
              {d.data!.messages.map((m) => (
                <li key={m.id} className="rounded-md border border-line p-2">
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted">
                    <Badge tone={agentTone(m.sender as any)}>{m.sender_name ?? m.sender}</Badge>→ {m.recipient ?? "everyone"} · {label(m.kind)} · {fmtTime(m.created_at)}
                  </div>
                  <p className="whitespace-pre-wrap">{m.body}</p>
                </li>
              ))}
            </ul>
          )
        )}
        {tab === "history" && (
          <ul className="space-y-1.5">
            {[...d.data!.events].reverse().map((e) => (
              <li key={e.id}>
                <span className="text-muted">{fmtTime(e.created_at)}</span> · <b>{e.actor}</b> {label(e.kind)}
                {Object.entries(e.details).filter(([k, v]) => v !== undefined && v !== "" && k !== "fingerprints").slice(0, 4).map(([k, v]) => (
                  <div key={k} className="ml-3 truncate text-muted">{label(k)}: {typeof v === "string" ? v : JSON.stringify(v)}</div>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
