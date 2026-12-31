// Mission control, made of widgets you can add, remove, resize and reorder ("Customize").
// The layout is saved in Settings (the same for every project).
import { useMemo, useState, type DragEvent, type ReactNode } from "react";
import {
  AlertTriangle, ArrowRight, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, EyeOff, GripVertical, LayoutGrid, Plus, RotateCcw,
} from "lucide-react";
import type { ActivityLog, AgentId, ProjectHealth, Snapshot, UsageStatus } from "@brimtail/shared-types";
import { fmtReset, fmtTime, label, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, NoProject, PageHeader, Stat, agentTone, cn } from "../components/ui";
import { StackedBars } from "../components/Charts";

interface AgentCard {
  workers?: { id: string; name: string; job: "review" | "task"; title: string }[]; agent: AgentId; state: string; doing: string; paused: string | null; usage: UsageStatus }
interface OverviewData {
  counts: Record<string, number>;
  task_status: { status: string; n: number }[];
  usage: UsageStatus[];
  recent: ActivityLog[];
  attention: { title: string; detail: string; page: string; arg?: string; tone: string }[];
  milestone: { title: string; done: number; total: number } | null;
  recent_done: { id: string; title: string; assigned_agent: AgentId | null; updated_at: string }[];
  next_up: { id: string; title: string; assigned_agent: AgentId | null; status: string; priority: string }[];
  agents: AgentCard[];
}

const STATE: Record<string, { label: string; tone: string }> = {
  running: { label: "Running now", tone: "blue" },
  active: { label: "Active", tone: "green" },
  awaiting_review: { label: "Awaiting review", tone: "purple" },
  usage_limited: { label: "Out of usage", tone: "red" },
  idle: { label: "Available", tone: "gray" },
  stale: { label: "Stale", tone: "yellow" },
  stopped: { label: "Stopped by you", tone: "red" },
  paused: { label: "Paused", tone: "yellow" },
  disconnected: { label: "Not connected", tone: "gray" },
};
const NAME: Record<AgentId, string> = { claude: "Claude", codex: "Codex" };

/** Turns raw activity-log actions into short sentences; low-value reads are skipped. */
function describe(a: ActivityLog): string | null {
  const act = a.action;
  // Agents' actions are recorded twice (the tool call and what it did): show the tool call only.
  if ((a.actor === "claude" || a.actor === "codex") && !act.startsWith("tool.")) return null;
  if (/^tool\.(memory_search|memory_get|task_get|project_get|agent_read_inbox|agent_get|usage_get|session_whoami|handoff_get|file_lock_check|plan_get|graph_links|playbook_list|playbook_get|artifact_list|artifact_get|preview_status|message_get)/.test(act)) return null;
  const map: Record<string, string> = {
    "task.complete": "completed a task",
    "task.claim": "started a task",
    "task.create": "created a task",
    "task.review": "reviewed a task",
    "memory.create": "saved a memory",
    "memory.update": "updated a memory",
    "handoff.create": "handed off work",
    "handoff.accept": "accepted a handoff",
    "checkpoint.save": "saved a checkpoint",
    "plan.propose": "proposed a plan",
    "plan.agreed": "agreed a plan",
    "managed.run.start": "was woken by managed mode",
    "managed.run.finish": "finished a managed run",
    "worker.start": "started a worker",
    "worker.end": "ended a worker",
    "usage.report": "usage was updated",
    "message.send": "sent a message",
    "snapshot.create": "took a snapshot",
    "artifact.share": "shared an artifact",
    "artifact.review": "reviewed an artifact",
    "playbook.save": "saved a playbook",
  };
  if (map[act]) return map[act];
  if (act.startsWith("tool.")) return TOOL_WORDS[act.slice(5)] ?? act.slice(5).replace(/_/g, " ");
  return ACTION_WORDS[act] ?? act.replace(/[._]/g, " ");
}

/** Agent tool calls in plain words. */
const TOOL_WORDS: Record<string, string> = {
  agent_report_activity: "updated its status",
  agent_send_message: "sent a message",
  agent_request_review: "asked for a review",
  agent_submit_review: "reviewed a task",
  agent_share_capabilities: "shared its skill card",
  agent_report_blocker: "reported a blocker",
  agent_request_decision: "asked you to decide something",
  task_create: "created a task",
  task_claim: "started a task",
  task_update: "updated a task",
  task_complete: "completed a task",
  task_release: "gave up a task",
  task_transfer: "moved a task",
  task_self_assess: "rated its own work",
  memory_create: "saved a memory",
  memory_update: "updated a memory",
  memory_archive: "archived a memory",
  memory_connect: "linked two memories",
  plan_propose: "proposed a plan",
  plan_respond: "answered a plan",
  review_respond: "answered review findings",
  handoff_create: "handed off work",
  handoff_accept: "accepted a handoff",
  checkpoint_save: "saved a checkpoint",
  file_lock_acquire: "locked a file",
  file_lock_release: "unlocked a file",
  artifact_share: "shared an artifact",
  artifact_review: "reviewed an artifact",
  playbook_save: "saved a playbook",
  project_update_progress: "updated the project progress",
  usage_report: "reported its usage",
  usage_report_limit: "hit a usage limit",
};
/** Other recorded actions in plain words. */
const ACTION_WORDS: Record<string, string> = {
  "project.update": "updated the project",
  "preview.start": "started the web preview",
  "preview.stop": "stopped the web preview",
  "settings.update": "changed settings",
  "job.run": "ran a scheduled job",
  "health.tests": "ran the tests",
  "health.audit": "ran a dependency audit",
  "snapshot.restore": "restored a snapshot",
  "session.authorize": "connected an agent session",
  "conversation.create": "started a conversation",
  "backup.create": "made a backup",
  "lock.release": "unlocked a file",
  "lock.acquire": "locked a file",
  "task.handoff": "handed a task over",
  "artifact.archive": "archived an artifact",
  "playbook.publish": "published a playbook",
};

const barTone = (pct: number | null) => (pct === null ? "bg-zinc-600" : pct <= 10 ? "bg-red-500" : pct <= 25 ? "bg-yellow-500" : "bg-emerald-500");
const ringTone = (pct: number | null) => (pct === null ? "#52525b" : pct <= 10 ? "#ef4444" : pct <= 25 ? "#eab308" : "#10b981");

function UsageBar({ u }: { u: UsageStatus }) {
  const pct = u.percent_remaining;
  return (
    <div>
      <div className="flex items-baseline justify-between text-[11px] text-muted">
        <span>{pct === null ? "Usage unknown" : `${pct}% left${u.tightest ? ` (${u.tightest})` : ""}`}</span>
        {(u.tightest_reset_at ?? u.reset_at) && <span>{fmtReset(u.tightest_reset_at ?? u.reset_at)}</span>}
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-hover">
        <div className={cn("h-full rounded-full", barTone(pct))} style={{ width: `${pct ?? 100}%`, opacity: pct === null ? 0.3 : 1 }} />
      </div>
    </div>
  );
}

/** A ring gauge: percent left, or "?" when unknown (never guessed). */
function Ring({ pct, title, sub }: { pct: number | null; title: string; sub: string }) {
  const r = 30;
  const c = 2 * Math.PI * r;
  return (
    <div className="flex flex-col items-center gap-1">
      <svg width={76} height={76} viewBox="0 0 76 76" role="img" aria-label={`${title}: ${pct === null ? "unknown" : `${pct}% left`}`}>
        <circle cx={38} cy={38} r={r} fill="none" stroke="var(--hover)" strokeWidth={7} />
        {pct !== null && (
          <circle cx={38} cy={38} r={r} fill="none" stroke={ringTone(pct)} strokeWidth={7} strokeLinecap="round" strokeDasharray={`${(pct / 100) * c} ${c}`} transform="rotate(-90 38 38)" />
        )}
        <text x={38} y={42} textAnchor="middle" fontSize={15} fontWeight={600} fill="var(--text)">{pct === null ? "?" : `${Math.round(pct)}%`}</text>
      </svg>
      <div className="text-[11px] font-medium">{title}</div>
      <div className="text-[10px] text-muted">{sub}</div>
    </div>
  );
}

// ---------------- widgets ----------------

type Ctx = { d?: OverviewData; go: (p: string, a?: string) => void; projectId: string; progress: string };
interface WidgetDef { title: string; description: string; defaultSpan: number; render: (c: Ctx) => ReactNode; bare?: boolean }

const WIDGETS: Record<string, WidgetDef> = {
  progress: {
    title: "Project progress",
    description: "Tasks done and the current milestone",
    defaultSpan: 4,
    bare: true,
    render: ({ d }) => {
      const total = (d?.task_status ?? []).reduce((a, b) => a + b.n, 0);
      const done = d?.counts.tasks_done ?? 0;
      const pct = total ? Math.round((done / total) * 100) : 0;
      return (
        <div className="h-full rounded-lg border border-line bg-panel px-4 py-3">
          <div className="flex items-baseline justify-between">
            <span className="text-[11px] uppercase tracking-wide text-muted">Project progress</span>
            <span className="text-xs text-muted">{done} of {total} tasks</span>
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{pct}%</div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-hover"><div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct}%` }} /></div>
          {d?.milestone && (
            <div className="mt-2 text-xs text-muted">Current milestone: <span className="text-fg">{d.milestone.title}</span> · {d.milestone.done}/{d.milestone.total} done</div>
          )}
        </div>
      );
    },
  },
  counts: {
    title: "Counts",
    description: "Open tasks, memories, sessions",
    defaultSpan: 2,
    bare: true,
    render: ({ d }) => (
      <div className="grid h-full grid-cols-3 gap-2 [&>*]:h-full">
        <Stat label="Open tasks" value={d?.counts.tasks_open ?? "—"} />
        <Stat label="Memories" value={d?.counts.memories ?? "—"} />
        <Stat label="Sessions" value={d?.counts.sessions ?? "—"} />
      </div>
    ),
  },
  agents: {
    title: "Agents",
    description: "What each agent is doing and its usage",
    defaultSpan: 6,
    bare: true,
    render: ({ d, go }) => (
      <div className="grid grid-cols-2 gap-3">
        {(d?.agents ?? []).map((a) => {
          const st = STATE[a.state] ?? { label: a.state, tone: "gray" };
          return (
            <button key={a.agent} onClick={() => go("monitor")} className="rounded-lg border border-line bg-panel p-4 text-left transition-colors hover:border-accent/40">
              <div className="flex items-center gap-2">
                <span className={cn("grid h-8 w-8 place-items-center rounded-full text-sm font-semibold text-white", a.agent === "claude" ? "bg-[var(--claude)]" : "bg-[var(--codex)]")}>{NAME[a.agent][0]}</span>
                <span className="font-semibold">{NAME[a.agent]}</span>
                <Badge tone={st.tone}>{st.label}</Badge>
                <span className="flex-1" />
                <ChevronRight size={14} className="text-muted" />
              </div>
              {a.doing && a.doing !== st.label && <div className="mt-2 truncate text-[13px]">{a.doing}</div>}
              {a.paused && <div className="mt-0.5 truncate text-xs text-yellow-500">{a.paused}</div>}
              {(a.workers ?? []).map((w) => (
                <div key={w.id} className="mt-1.5 flex items-center gap-1.5 text-xs">
                  <Badge tone={a.agent}>{w.name}</Badge>
                  <span className="min-w-0 truncate text-muted">{w.job === "review" ? "Reviewing" : "Working on"} "{w.title}"</span>
                </div>
              ))}
              <div className="mt-3"><UsageBar u={a.usage} /></div>
            </button>
          );
        })}
      </div>
    ),
  },
  usage_rings: {
    title: "Usage left",
    description: "Ring gauges for each agent's 5-hour and weekly limits",
    defaultSpan: 3,
    render: ({ d }) => (
      <div className="flex flex-wrap justify-around gap-3">
        {(d?.usage ?? []).map((u) => (
          <div key={u.agent_id} className="flex gap-2">
            <Ring pct={u.session_percent_remaining ?? null} title={`${NAME[u.agent_id as AgentId]} · 5-hour`} sub={u.reset_at ? fmtReset(u.reset_at) : "no reading"} />
            <Ring pct={u.weekly_percent_remaining ?? null} title={`${NAME[u.agent_id as AgentId]} · weekly`} sub={u.weekly_reset_at ? fmtReset(u.weekly_reset_at) : "no reading"} />
          </div>
        ))}
      </div>
    ),
  },
  attention: {
    title: "Needs attention",
    description: "Decisions, blocked tasks, reviews, handoffs waiting on you",
    defaultSpan: 2,
    render: ({ d, go }) =>
      (d?.attention ?? []).length === 0 ? (
        <p className="flex items-center gap-1.5 text-xs text-muted"><CheckCircle2 size={14} className="text-emerald-400" /> Nothing is waiting on you.</p>
      ) : (
        <div className="-mx-1.5 space-y-0.5">
          {d!.attention.map((x, i) => (
            <button key={i} onClick={() => go(x.page, x.arg)} className="flex w-full items-start gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-hover">
              <span className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", { red: "bg-red-500", yellow: "bg-yellow-500", purple: "bg-accent", blue: "bg-blue-400" }[x.tone] ?? "bg-zinc-500")} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{x.title}</span>
                <span className="block truncate text-[11px] text-muted">{x.detail}</span>
              </span>
            </button>
          ))}
        </div>
      ),
  },
  next_up: {
    title: "Next up",
    description: "The next tasks and the ones just finished",
    defaultSpan: 2,
    render: ({ d, go }) => (
      <>
        {(d?.next_up ?? []).length === 0 ? <p className="text-xs text-muted">No planned or open tasks.</p> : (
          <div className="-mx-1.5 space-y-0.5">
            {d!.next_up.map((t) => (
              <button key={t.id} onClick={() => go("tasks", t.id)} className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-hover">
                <ArrowRight size={12} className="shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate text-[13px]">{t.title}</span>
                <Badge>{label(t.status)}</Badge>
                {t.assigned_agent && <Badge tone={agentTone(t.assigned_agent)}>{t.assigned_agent}</Badge>}
              </button>
            ))}
          </div>
        )}
        {(d?.recent_done ?? []).length > 0 && (
          <>
            <div className="mb-1 mt-3 text-[11px] uppercase tracking-wide text-muted">Recently completed</div>
            {d!.recent_done.map((t) => (
              <div key={t.id} className="flex items-center gap-2 py-0.5 text-xs">
                <CheckCircle2 size={12} className="shrink-0 text-emerald-400" />
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <span className="text-muted">{fmtTime(t.updated_at)}</span>
              </div>
            ))}
          </>
        )}
      </>
    ),
  },
  activity: {
    title: "Recent activity",
    description: "What happened lately, in plain words",
    defaultSpan: 2,
    render: ({ d }) => {
      const recent = (d?.recent ?? []).map((a) => ({ a, text: describe(a) })).filter((x) => x.text).slice(0, 10);
      return recent.length === 0 ? <p className="text-xs text-muted">Nothing yet.</p> : (
        <div className="space-y-1.5">
          {recent.map(({ a, text }) => (
            <div key={a.id} className="flex items-center gap-2 text-xs">
              <Badge tone={agentTone(a.actor)}>{a.actor_name ?? a.actor}</Badge>
              <span className="min-w-0 flex-1 truncate">{text}</span>
              <span className="shrink-0 text-muted">{fmtTime(a.created_at)}</span>
            </div>
          ))}
        </div>
      );
    },
  },
  health: { title: "Project health", description: "The health score and its metrics", defaultSpan: 2, render: (c) => <HealthWidget {...c} /> },
  completed_chart: { title: "Tasks completed", description: "Per day for the last 14 days, by agent", defaultSpan: 3, render: (c) => <CompletedWidget {...c} /> },
  artifacts: { title: "Artifacts to review", description: "Shared artifacts not approved yet", defaultSpan: 2, render: (c) => <ArtifactsWidget {...c} /> },
  snapshots: { title: "Time Machine", description: "The latest snapshots", defaultSpan: 2, render: (c) => <SnapshotsWidget {...c} /> },
  jobs: { title: "Scheduled jobs", description: "What runs next", defaultSpan: 2, render: (c) => <JobsWidget {...c} /> },
  preview: { title: "Web preview", description: "Whether the dev server is running", defaultSpan: 2, render: (c) => <PreviewWidget {...c} /> },
  notes: {
    title: "Progress notes",
    description: "The project's progress text",
    defaultSpan: 6,
    render: ({ progress }) => (progress ? <p className="prose-pre max-h-48 overflow-auto text-[13px] text-fg/90">{progress}</p> : <p className="text-xs text-muted">No progress notes yet.</p>),
  },
};

const DEFAULT_LAYOUT = ["progress", "counts", "agents", "attention", "next_up", "activity", "notes"].map((id) => ({ id, span: WIDGETS[id].defaultSpan }));
const SPANS = [2, 3, 4, 6];
const SPAN_CLASS: Record<number, string> = { 2: "col-span-2", 3: "col-span-3", 4: "col-span-4", 6: "col-span-6" };

function HealthWidget({ projectId, go }: Ctx) {
  const h = useRpc<ProjectHealth>("health.get", { project_id: projectId }, ["health", "tasks"]).data;
  if (!h) return null;
  return (
    <button className="w-full text-left" onClick={() => go("health")}>
      <div className="flex items-baseline gap-2">
        <span className={cn("text-3xl font-semibold tabular-nums", h.score === null ? "text-muted" : h.score >= 80 ? "text-emerald-400" : h.score >= 50 ? "text-yellow-400" : "text-red-400")}>{h.score ?? "?"}</span>
        <span className="text-xs text-muted">{h.score === null ? "nothing measured yet" : `out of 100 · ${h.known_weight}% of the weight known`}</span>
      </div>
      <div className="mt-2 space-y-1">
        {h.metrics.map((m) => (
          <div key={m.key} className="flex items-center gap-2 text-[11px]">
            <span className="w-24 shrink-0 text-muted">{m.label}</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">{m.score !== null && <div className={cn("h-full rounded-full", m.score >= 80 ? "bg-emerald-500" : m.score >= 50 ? "bg-yellow-500" : "bg-red-500")} style={{ width: `${Math.max(3, m.score)}%` }} />}</div>
            <span className="w-12 text-right tabular-nums">{m.score ?? "unknown"}</span>
          </div>
        ))}
      </div>
    </button>
  );
}

function CompletedWidget({ projectId }: Ctx) {
  const a = useRpc<{ completed_by_day: Record<string, any>[] }>("analytics.get", { project_id: projectId, days: 14 }, ["tasks"]).data;
  if (!a) return null;
  return (
    <StackedBars
      rows={a.completed_by_day}
      series={[{ key: "codex", label: "Codex", color: "var(--chart-codex)" }, { key: "claude", label: "Claude", color: "var(--chart-claude)" }]}
      xLabel={(r) => new Date(`${r.day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
      height={130}
    />
  );
}

function ArtifactsWidget({ projectId, go }: Ctx) {
  const list = useRpc<{ id: string; title: string; status: string; created_by: string; version: number; updated_at: string }[]>("artifacts.list", { project_id: projectId }, ["artifacts"]).data ?? [];
  const open = list.filter((x) => x.status === "in_review" || x.status === "changes_requested").slice(0, 6);
  return open.length === 0 ? <p className="text-xs text-muted">Nothing waiting for review.</p> : (
    <div className="-mx-1.5 space-y-0.5">
      {open.map((x) => (
        <button key={x.id} onClick={() => go("artifacts", x.id)} className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-hover">
          <span className="min-w-0 flex-1 truncate">{x.title}</span>
          <Badge tone={agentTone(x.created_by)}>{x.created_by}</Badge>
          <span className="text-muted">v{x.version}</span>
        </button>
      ))}
    </div>
  );
}

function SnapshotsWidget({ projectId, go }: Ctx) {
  const r = useRpc<{ snapshots: Snapshot[] }>("snapshots.list", { project_id: projectId }, ["snapshots"]);
  if (r.error) return <p className="text-xs text-muted">{r.error}</p>;
  const list = (r.data?.snapshots ?? []).slice(0, 5);
  return list.length === 0 ? <p className="text-xs text-muted">No snapshots yet.</p> : (
    <div className="space-y-1">
      {list.map((x) => (
        <button key={x.id} onClick={() => go("timemachine")} className="flex w-full items-center gap-2 text-left text-xs hover:text-fg">
          <span className="min-w-0 flex-1 truncate">{x.label}</span>
          <span className="shrink-0 text-muted">{fmtTime(x.created_at)}</span>
        </button>
      ))}
    </div>
  );
}

function JobsWidget({ projectId, go }: Ctx) {
  const jobs = useRpc<{ id: string; name: string; enabled: boolean; next_run_at: string | null; last_status: string | null }[]>("jobs.list", { project_id: projectId }, ["jobs"]).data ?? [];
  const on = jobs.filter((j) => j.enabled).sort((a, b) => (a.next_run_at ?? "").localeCompare(b.next_run_at ?? "")).slice(0, 5);
  return on.length === 0 ? <p className="text-xs text-muted">No scheduled jobs.</p> : (
    <div className="space-y-1">
      {on.map((j) => (
        <button key={j.id} onClick={() => go("jobs")} className="flex w-full items-center gap-2 text-left text-xs">
          <span className="min-w-0 flex-1 truncate">{j.name}</span>
          {j.last_status === "failed" && <Badge tone="red">failed</Badge>}
          <span className="shrink-0 text-muted">{j.next_run_at ? new Date(j.next_run_at).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "—"}</span>
        </button>
      ))}
    </div>
  );
}

function PreviewWidget({ projectId, go }: Ctx) {
  const p = useRpc<{ running: boolean; url: string | null; config: { command: string } }>("preview.status", { project_id: projectId }, ["preview"]).data;
  if (!p) return null;
  return (
    <button onClick={() => go("preview")} className="w-full text-left text-xs">
      <div className="flex items-center gap-2">
        <Badge tone={p.running ? "green" : "gray"}>{p.running ? "Running" : "Not running"}</Badge>
        <span className="truncate font-mono text-muted">{p.url ?? p.config.command ?? ""}</span>
      </div>
      <p className="mt-1.5 text-muted">{p.config.command ? "Open the Preview page to see the page live." : "Set a dev server command on the Preview page."}</p>
    </button>
  );
}

// ---------------- page ----------------

export default function Overview() {
  const { project, go, settings, updateSettings } = useApp();
  const o = useRpc<OverviewData>(project ? "overview.get" : null, { project_id: project?.id }, ["memories", "tasks", "messages", "sessions", "handoffs", "usage", "activity", "locks", "team", "managed"]);
  const [editing, setEditing] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const saved = settings?.dashboard?.widgets ?? [];
  const layout = useMemo(() => (saved.length ? saved.filter((w) => WIDGETS[w.id]) : DEFAULT_LAYOUT), [JSON.stringify(saved)]);
  if (!project) return <NoProject />;
  const save = (widgets: { id: string; span: number }[]) => updateSettings({ dashboard: { widgets } });
  const hidden = Object.keys(WIDGETS).filter((id) => !layout.some((w) => w.id === id));
  const move = (i: number, by: number) => {
    const next = [...layout];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    save(next);
  };
  const onDrop = (e: DragEvent, target: string) => {
    e.preventDefault();
    if (!dragging || dragging === target) return;
    const next = layout.filter((w) => w.id !== dragging);
    const at = next.findIndex((w) => w.id === target);
    next.splice(at, 0, layout.find((w) => w.id === dragging)!);
    setDragging(null);
    save(next);
  };
  const ctx: Ctx = { d: o.data, go, projectId: project.id, progress: project.progress };

  return (
    <div>
      <PageHeader
        title={project.name}
        subtitle={project.description || "Mission control: what the agents are doing, what's in the way, and what's next"}
        actions={
          <div className="flex items-center gap-2">
            {editing && <Button size="sm" variant="ghost" onClick={() => save([])} title="Back to the original layout"><RotateCcw size={13} /> Reset</Button>}
            <Button size="sm" variant={editing ? "primary" : "default"} onClick={() => setEditing(!editing)}><LayoutGrid size={13} /> {editing ? "Done" : "Customize"}</Button>
          </div>
        }
      />
      <div className="space-y-4 p-6">
        {editing && (
          <div className="rounded-lg border border-dashed border-accent/50 bg-accent/5 p-3 text-xs">
            <div className="mb-2 text-muted">Drag widgets by the handle (or use the arrows) to reorder, pick a width, or hide them. Hidden widgets can be added back here.</div>
            {hidden.length === 0 ? <span className="text-muted">Every widget is on the page.</span> : (
              <div className="flex flex-wrap gap-2">
                {hidden.map((id) => (
                  <button key={id} onClick={() => save([...layout, { id, span: WIDGETS[id].defaultSpan }])} className="flex items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-1 hover:border-accent/50" title={WIDGETS[id].description}>
                    <Plus size={12} /> {WIDGETS[id].title}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="grid grid-cols-6 gap-4">
          {layout.map((w, i) => {
            const def = WIDGETS[w.id];
            const body = def.render(ctx);
            return (
              <div
                key={w.id}
                className={cn(SPAN_CLASS[w.span] ?? "col-span-2", "flex min-w-0 flex-col", editing && "overflow-hidden rounded-lg ring-1 ring-accent/30", dragging === w.id && "opacity-40")}
                draggable={editing}
                onDragStart={() => setDragging(w.id)}
                onDragEnd={() => setDragging(null)}
                onDragOver={(e) => editing && e.preventDefault()}
                onDrop={(e) => onDrop(e, w.id)}
              >
                {editing && (
                  <div className="flex shrink-0 items-center gap-1 bg-accent/10 px-2 py-1 text-[11px]">
                    <GripVertical size={13} className="cursor-grab text-muted" />
                    <span className="flex-1 font-medium">{def.title}</span>
                    {SPANS.map((sp) => (
                      <button key={sp} onClick={() => save(layout.map((x) => (x.id === w.id ? { ...x, span: sp } : x)))} className={cn("rounded px-1.5", w.span === sp ? "bg-accent text-white" : "text-muted hover:text-fg")} title={`${sp === 6 ? "Full" : `${sp}/6`} width`}>
                        {sp === 6 ? "Full" : sp === 3 ? "½" : sp === 2 ? "⅓" : "⅔"}
                      </button>
                    ))}
                    <button onClick={() => move(i, -1)} className="p-0.5 text-muted hover:text-fg" title="Move earlier"><ChevronUp size={13} /></button>
                    <button onClick={() => move(i, 1)} className="p-0.5 text-muted hover:text-fg" title="Move later"><ChevronDown size={13} /></button>
                    <button onClick={() => save(layout.filter((x) => x.id !== w.id))} className="p-0.5 text-muted hover:text-red-400" title="Hide"><EyeOff size={13} /></button>
                  </div>
                )}
                {def.bare ? <div className="min-h-0 flex-1 [&>*]:h-full">{body}</div> : (
                  <Card
                    className={cn("min-h-0 flex-1", editing && "rounded-t-none border-t-0")}
                    title={w.id === "attention" ? <span className="flex items-center gap-1.5"><AlertTriangle size={14} className="text-yellow-500" /> {def.title}</span> : def.title}
                    action={w.id === "next_up" ? <button className="text-xs text-accent" onClick={() => go("tasks")}>Board →</button> : w.id === "activity" ? <button className="text-xs text-accent" onClick={() => go("activity")}>All →</button> : undefined}
                  >
                    {body}
                  </Card>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
