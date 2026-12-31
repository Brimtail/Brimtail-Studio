import { useEffect, useState } from "react";
import { thresholdsFor, type AgentId, type UsageSnapshot, type UsageStatus, type UsageThresholds } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Field, Input, PageHeader, Toggle, agentTone, statusTone } from "../components/ui";

export default function UsagePage() {
  const { settings, updateSettings } = useApp();
  const status = useRpc<UsageStatus[]>("usage.status", {}, ["usage"]);
  const th = settings?.usage_thresholds ?? { info: 25, prepare_handoff: 10, stop_new_tasks: 5 };
  // Each agent has its own values; editing one leaves the other alone.
  const setFor = (agent: AgentId, key: keyof UsageThresholds, value: number) => {
    const per = { claude: thresholdsFor({ usage_thresholds: th }, "claude"), codex: thresholdsFor({ usage_thresholds: th }, "codex") };
    per[agent] = { ...per[agent], [key]: value };
    updateSettings({ usage_thresholds: { ...th, per_agent: per } });
  };
  const ROWS: [keyof UsageThresholds, string][] = [
    ["info", "Informational warning at (% left)"],
    ["prepare_handoff", "Prepare handoff at"],
    ["stop_new_tasks", "Checkpoint and stop new tasks at"],
  ];

  return (
    <div>
      <PageHeader
        title="Usage Monitor"
        subtitle="Read automatically from the tools themselves: Codex every 10 minutes and after each run, Claude after each automatic run. Nothing is estimated; anything not reported shows as Unknown."
      />
      <div className="space-y-5 p-6">
        <div className="grid grid-cols-2 gap-4">
          {(status.data ?? []).map((u) => <AgentUsage key={u.agent_id} u={u} />)}
        </div>
        <Card title="Warning thresholds">
          <p className="mb-3 text-xs text-muted">Applied only when a real percentage is reported. Limit errors always trigger a safe handoff.</p>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {(["claude", "codex"] as const).map((agent) => {
              const t = thresholdsFor({ usage_thresholds: th }, agent);
              return (
                <div key={agent} className="rounded-md border border-line p-3">
                  <div className="mb-2"><Badge tone={agentTone(agent)}>{agent === "claude" ? "Claude" : "Codex"}</Badge></div>
                  <div className="grid grid-cols-3 items-end gap-3">
                    {ROWS.map(([k, lbl]) => (
                      <Field key={k} label={lbl}>
                        <Input type="number" min={0} max={100} value={t[k]} onChange={(e) => setFor(agent, k, Number(e.target.value))} />
                      </Field>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="mt-4">
            <Toggle checked={!!settings?.auto_resume} onChange={(v) => updateSettings({ auto_resume: v })} label="Wake agents automatically after a usage reset: at the reset time (or when a new reading shows usage is back), then up to 2 more tries 5 minutes apart. You're notified each try, and asked to step in if all 3 fail." />
          </div>
        </Card>
      </div>
    </div>
  );
}

function AgentUsage({ u }: { u: UsageStatus }) {
  const act = useAction();
  const hist = useRpc<UsageSnapshot[]>("usage.history", { agent_id: u.agent_id }, ["usage"]);
  const [refreshing, setRefreshing] = useState(false);
  const blank = { used5: "", reset5: "", usedW: "", resetW: "", note: "" };
  const [f, setF] = useState(blank);
  const pct = u.percent_remaining;
  // You type "% used" exactly as Claude/Codex show it; it's stored as % left.
  // A box left empty keeps the current value for that limit.
  const left = (used: string, current: number | null) => (used === "" ? current : Math.max(0, Math.min(100, 100 - Number(used))));
  const iso = (v: string, current: string | null) => (v ? new Date(v).toISOString() : current);
  const submit = (extra: Record<string, unknown> = {}) =>
    act(
      () =>
        rpc("usage.manual", {
          agent_id: u.agent_id as AgentId,
          percent_remaining: left(f.used5, u.session_percent_remaining),
          weekly_percent_remaining: left(f.usedW, u.weekly_percent_remaining),
          reset_at: iso(f.reset5, u.reset_at),
          weekly_reset_at: iso(f.resetW, u.weekly_reset_at),
          note: f.note || null,
          ...extra,
        }),
      "Recorded",
    ).then((saved) => {
      if (saved !== undefined) setF((current) => current === f ? blank : current);
    });

  return (
    <Card
      title={<span className="flex items-center gap-2"><Badge tone={agentTone(u.agent_id)}>{u.agent_id === "codex" ? "Codex" : "Claude"}</Badge></span>}
      action={
        <span className="flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={refreshing}
            title={u.agent_id === "codex" ? "Ask Codex for its current limits (free)" : "Claude only reports usage with a reply, so this sends one tiny prompt (uses a sliver of usage)"}
            onClick={() => {
              setRefreshing(true);
              act(() => rpc("usage.refresh", { agent: u.agent_id }), "Usage updated").finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? "Reading…" : u.agent_id === "codex" ? "Refresh (free)" : "Refresh (tiny prompt)"}
          </Button>
          <Badge tone={statusTone(u.level)}>{label(u.level)}</Badge>
        </span>
      }
    >
      <div className="mb-3 space-y-3">
        <LimitBar name="5-hour limit" left={u.session_percent_remaining} reset={u.reset_at} tight={u.tightest === "5-hour"} />
        <LimitBar name="Weekly limit" left={u.weekly_percent_remaining} reset={u.weekly_reset_at} tight={u.tightest === "weekly"} />
        {pct === null && <div className="text-xs text-muted">Nothing reported yet. Enter what Claude/Codex shows you below.</div>}
      </div>
      <dl className="grid grid-cols-[150px_1fr] gap-y-1 text-xs">
        <dt className="text-muted">Availability</dt><dd><Badge tone={statusTone(u.availability)}>{label(u.availability)}</Badge></dd>
        <dt className="text-muted">Last usage update</dt><dd>{fmtTime(u.last_update)}</dd>
        <dt className="text-muted">Last successful call</dt><dd>{fmtTime(u.last_successful_execution)}</dd>
      </dl>
      <div className="mt-4 space-y-2 rounded-md border border-line p-2.5">
        <div className="text-xs font-semibold">Enter manually <span className="font-normal text-muted">(type "% used" as the app shows it; leave a box empty to keep it)</span></div>
        <div className="grid grid-cols-[90px_1fr_1fr] items-center gap-2 text-xs">
          <span className="text-muted">5-hour</span>
          <Input type="number" min={0} max={100} placeholder="% used" value={f.used5} onChange={(e) => setF({ ...f, used5: e.target.value })} />
          <Input type="datetime-local" value={f.reset5} onChange={(e) => setF({ ...f, reset5: e.target.value })} title="5-hour reset time" />
          <span className="text-muted">Weekly</span>
          <Input type="number" min={0} max={100} placeholder="% used" value={f.usedW} onChange={(e) => setF({ ...f, usedW: e.target.value })} />
          <Input type="datetime-local" value={f.resetW} onChange={(e) => setF({ ...f, resetW: e.target.value })} title="Weekly reset time" />
        </div>
        <Input placeholder="Note (optional)" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        <div className="flex gap-2">
          <Button size="sm" onClick={() => submit()}>Save</Button>
          <Button size="sm" variant="ghost" className="text-red-400" onClick={() => submit({ limit_reached: true })}>Mark limit reached</Button>
          {u.limit_reached && <Button size="sm" variant="ghost" onClick={() => submit({ limit_reached: false })}>Confirm available again</Button>}
        </div>
      </div>
      <UsageHistory items={hist.data ?? []} />
    </Card>
  );
}

function LimitBar({ name, left, reset, tight }: { name: string; left: number | null; reset: string | null; tight: boolean }) {
  const used = left === null ? null : Math.round((100 - left) * 10) / 10;
  return (
    <div>
      <div className="flex items-baseline justify-between text-xs">
        <span className={tight ? "font-semibold" : "text-muted"}>
          {name}
          {tight && <span className="ml-1.5 rounded bg-hover px-1 text-[10px] text-muted">closest to running out</span>}
        </span>
        <span className="tabular-nums">{left === null ? <span className="text-muted">Unknown</span> : <><b>{left}%</b> left <span className="text-muted">({used}% used)</span></>}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded bg-hover">
        {left !== null && <div className={left <= 10 ? "h-full bg-red-500" : left <= 25 ? "h-full bg-yellow-500" : "h-full bg-emerald-500"} style={{ width: `${left}%` }} />}
      </div>
      <div className="mt-0.5 text-[11px] text-muted">{!reset ? "Reset time unknown" : Date.parse(reset) <= Date.now() ? "Reset time passed, waiting for a new reading" : `Resets ${new Date(reset).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", month: "short", day: "numeric" })}`}</div>
    </div>
  );
}

const SHOW_MS = 5000;

/** New entries pop up for a few seconds and fade out; the full list is behind "History". */
function UsageHistory({ items }: { items: UsageSnapshot[] }) {
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState(Date.now());
  const fresh = items.filter((h) => now - Date.parse(h.created_at) < SHOW_MS);
  useEffect(() => {
    if (!fresh.length) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [fresh.length, items]);
  const visible = showAll ? items : fresh;
  const row = (h: UsageSnapshot) => {
    const age = now - Date.parse(h.created_at);
    return (
      <div
        key={h.id}
        className="flex gap-2 text-[11px] text-muted transition-opacity duration-700"
        style={{ opacity: showAll || age < SHOW_MS - 1000 ? 1 : 0 }}
      >
        <span className="w-20 shrink-0">{fmtTime(h.created_at)}</span>
        <Badge>{h.source === "limit_error" ? "limit error" : h.source === "agent_report" ? "agent" : h.source === "adapter" ? "automatic" : h.source}</Badge>
        <span>
          {[h.percent_remaining !== null ? `5-hour ${h.percent_remaining}% left` : "", h.weekly_percent_remaining !== null ? `weekly ${h.weekly_percent_remaining}% left` : ""].filter(Boolean).join(" · ")}
          {h.limit_reached ? " Limit reached" : h.percent_remaining === null && h.weekly_percent_remaining === null ? "Available (no % given)" : ""}
          {h.note ? ` · ${h.note}` : ""}
        </span>
      </div>
    );
  };
  return (
    <div className="mt-3">
      <div className="min-h-5 space-y-1">{visible.slice(0, showAll ? 100 : 3).map(row)}</div>
      {items.length > 0 && (
        <button className="mt-1 text-[11px] text-muted hover:text-fg" onClick={() => setShowAll(!showAll)}>
          {showAll ? "Hide history" : `History (${items.length})`}
        </button>
      )}
    </div>
  );
}
