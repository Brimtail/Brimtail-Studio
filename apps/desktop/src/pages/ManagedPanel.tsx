import { useState } from "react";
import { Play, Square } from "lucide-react";
import type { AgentId, AgentModelChoice, AgentSetup, ManagedRun, ManagedSettings, ManagedState, ModelOptions } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Input, Modal, Select, Toggle, agentTone, cn } from "../components/ui";

const NAME: Record<AgentId, string> = { claude: "Claude", codex: "Codex" };
const RUN_TONE: Record<ManagedRun["status"], string> = { running: "blue", succeeded: "green", failed: "red", stopped: "gray", timed_out: "orange", limit_reached: "red" };

const duration = (r: ManagedRun) => {
  if (!r.finished_at) return "…";
  const s = Math.round((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** onBlur for a number box: saves a whole number from 1 to max, and puts the old value back for anything else. */
export const saveLimit = (value: number, max: number, onSave: (v: number) => void) => (e: { currentTarget: HTMLInputElement }) => {
  const next = e.currentTarget.valueAsNumber;
  if (!Number.isInteger(next) || next < 1 || next > max) e.currentTarget.value = String(value);
  else if (next !== value) onSave(next);
};

/** A number box with an "Unlimited" (or "Off") switch; 0 = unlimited/off. */
export function LimitField({ label: text, value, max, fallback, onSave, zero = "Unlimited" }: { label: string; value: number; max: number; fallback: number; onSave: (v: number) => void; zero?: string }) {
  const unlimited = value === 0;
  return (
    <label className="space-y-1">
      <span className="flex items-center justify-between gap-2 text-muted">
        {text}
        <Toggle checked={unlimited} onChange={(v) => onSave(v ? 0 : fallback)} label={<span className="text-[11px]">{zero}</span>} />
      </span>
      {unlimited ? (
        <Input value={zero === "Unlimited" ? "∞ Unlimited" : zero} disabled readOnly />
      ) : (
        <Input
          type="number" min={1} max={max} defaultValue={value} key={`v${value}`}
          onBlur={saveLimit(value, max, onSave)}
        />
      )}
    </label>
  );
}

/** Which model (and how much thinking) an agent's automatic runs use. Empty = the CLI's own default. */
function ModelPicker({ agent, value, options, onSave }: { agent: AgentId; value: AgentModelChoice; options?: ModelOptions; onSave: (v: AgentModelChoice) => void }) {
  const models = options?.models ?? [];
  const known = models.some((m) => m.id === value.model);
  const picked = models.find((m) => m.id === value.model);
  const efforts = picked?.efforts.length ? picked.efforts : ["low", "medium", "high", "xhigh", "max"];
  const def = options?.cli_default;
  const defText = def?.model ? `${def.model}${def.effort ? `, ${def.effort}` : ""}` : "its own setting";
  return (
    <div className="mt-2 grid grid-cols-[1fr_auto] gap-2 text-xs">
      <label className="space-y-1">
        <span className="text-muted">Model</span>
        <Select value={value.model} onChange={(e) => onSave({ ...value, model: e.target.value })}>
          <option value="">Default ({defText})</option>
          {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          {value.model && !known && <option value={value.model}>{value.model}</option>}
        </Select>
      </label>
      <label className="space-y-1">
        <span className="text-muted">Thinking</span>
        <Select value={value.effort} onChange={(e) => onSave({ ...value, effort: e.target.value })}>
          <option value="">Default</option>
          {efforts.map((e) => <option key={e} value={e}>{e}</option>)}
        </Select>
      </label>
      {picked?.note && <div className="col-span-2 text-[11px] text-muted">{picked.note}</div>}
      <div className="col-span-2 text-[11px] text-muted">Used from {NAME[agent]}'s next automatic run. Stronger models and more thinking use more of your usage.</div>
    </div>
  );
}

/** Managed mode for the current project: switches, live status, and the history of automatic runs. */
export default function ManagedPanel({ accounts }: { accounts?: AgentSetup[] }) {
  const { project, settings: app, updateSettings } = useApp();
  const act = useAction();
  const st = useRpc<ManagedState>(project ? "managed.get" : null, { project_id: project?.id }, ["managed", "usage", "settings", "halt", "sessions", "integrations"]);
  const modelOpts = useRpc<ModelOptions[]>("managed.models", {}, ["integrations"]);
  const [open, setOpen] = useState<ManagedRun | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);
  if (!project || !st.data) return null;
  const { settings: m, agents, runs } = st.data;
  const save = (patch: Partial<ManagedSettings>) => act(() => rpc("managed.update", { project_id: project.id, patch })).then(() => st.reload());

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Managed mode <span className="font-normal text-muted">· {project.name}</span>
          {m.enabled ? <Badge tone="green">On</Badge> : <Badge>Off</Badge>}
          {app?.halted && <Badge tone="red">Emergency stop on</Badge>}
        </span>
      }
      action={<Toggle checked={m.enabled} onChange={(v) => save({ enabled: v })} label={<span className="text-xs">{m.enabled ? "On" : "Off"}</span>} />}
    >
      {st.data.loop_paused && (
        <div className="mb-3 flex items-center gap-3 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-2.5 text-xs">
          <span className="flex-1">
            <b>Paused by the loop breaker:</b> {st.data.loop_paused}. Check Agent Chat; sending the agents a message also resumes them.
          </span>
          <Button size="sm" onClick={() => act(() => rpc("managed.resume_loop", { project_id: project.id }), "Resumed").then(() => st.reload())}>Resume</Button>
        </div>
      )}
      <p className="mb-3 text-xs text-muted">
        When it's on, Brimtail Studio starts an agent by itself whenever a message, review request or handoff arrives for it. The agent works in <span className="font-mono">{project.root_path ?? "(no folder)"}</span>, does its part, messages the other agent, and stops. Each run uses your subscription.
      </p>

      <div className="grid grid-cols-2 gap-3">
        {(["claude", "codex"] as AgentId[]).map((a) => {
          const s = agents[a];
          const signedIn = s.cli_installed ? accounts?.find((x) => x.agent === a && x.installed)?.signed_in : undefined;
          const signedOut = signedIn === false;
          return (
            <div key={a} className="rounded-md border border-line p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={agentTone(a)}>{NAME[a]}</Badge>
                {!s.cli_installed ? <Badge>Not installed</Badge> : signedOut ? <Badge tone="yellow">Not signed in</Badge> : signedIn ? <Badge tone="green">Connected</Badge> : null}
                <Toggle checked={m.agents[a]} onChange={(v) => save({ agents: { ...m.agents, [a]: v } as any })} label={<span className="text-xs">Wake automatically</span>} />
                <div className="flex-1" />
                {s.running ? (
                  <Button size="sm" variant="danger" onClick={() => act(() => rpc("managed.stop", { project_id: project.id, agent: a }), "Stopping")}>
                    <Square size={11} /> Stop
                  </Button>
                ) : (
                  <Button size="sm" disabled={!s.cli_installed || signedOut || !!app?.halted} title={signedOut ? "Sign in above first" : "Start this agent now to check its inbox"} onClick={() => act(() => rpc("managed.run_now", { project_id: project.id, agent: a }), `${NAME[a]} starting`)}>
                    <Play size={11} /> Run now
                  </Button>
                )}
              </div>
              <div className="mt-2 text-xs">
                {!s.cli_installed ? (
                  <span className="text-muted">Command-line tool not installed (use Install above).</span>
                ) : s.running ? (
                  <span className="text-accent">● Working now{s.queued ? " · another wake-up is queued" : ""}</span>
                ) : signedOut ? (
                  <span className="text-yellow-500">Not signed in yet (use Sign in above).</span>
                ) : s.resume_try ? (
                  <span className="text-accent">Waking up after its usage reset: try {s.resume_try} of 3</span>
                ) : s.queued ? (
                  <span className="text-accent">Starting in a moment…</span>
                ) : s.paused_reason ? (
                  <span className="text-yellow-500">Not started: {s.paused_reason}</span>
                ) : (
                  <span className="text-muted">Idle. Waits for something to arrive.</span>
                )}
              </div>
              <ModelPicker
                agent={a}
                value={m.models?.[a] ?? { model: "", effort: "" }}
                options={modelOpts.data?.find((o) => o.agent === a)}
                onSave={(v) => save({ models: { [a]: v } as any })}
              />
            </div>
          );
        })}
      </div>

      <div className="mt-3 rounded-md border border-line p-3">
        <div className="flex items-center gap-3">
          <span className="text-xs font-semibold">Workers</span>
          <Toggle checked={!!m.workers} onChange={(v) => save({ workers: v })} label={<span className="text-xs">{m.workers ? "On" : "Off"}</span>} />
          <div className="flex-1" />
          <span className="text-[11px] text-muted">At most {app?.workers_per_agent ?? 1} at a time for each AI (change it in Settings)</span>
        </div>
        <p className="mt-1.5 text-[11px] text-muted">
          While Claude or Codex is in the middle of a task, Brimtail starts a worker for a review that's waiting or a task that's ready. A worker does that one job, puts the result in the chat and loses its access. Workers use the same Claude and Codex limits, so those run out sooner. Turning this off lets running workers finish.
        </p>
        {st.data.workers.length > 0 && (
          <div className="mt-2 space-y-1.5">
            {st.data.workers.map((w) => (
              <div key={w.id} className="flex items-center gap-2 text-xs">
                <Badge tone={agentTone(w.agent)}>{w.name}</Badge>
                <span className="min-w-0 flex-1 truncate">{w.job === "review" ? "Reviewing" : "Working on"} "{w.title}"</span>
                <span className="text-muted">since {fmtTime(w.started_at)}</span>
                <Button size="sm" variant="ghost" onClick={() => act(() => rpc("workers.stop", { project_id: project.id, id: w.id }), "Stopping")}><Square size={11} /> Stop</Button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mt-3 grid grid-cols-3 gap-3 text-xs">
        <label className="space-y-1">
          <span className="text-muted">What agents may do</span>
          <Select value={m.permission} onChange={(e) => (e.target.value === "full" ? setConfirmFull(true) : save({ permission: "safe" }))}>
            <option value="safe">Safe: edit project files + run Python</option>
            <option value="full">Full: no permission checks</option>
          </Select>
        </label>
        <LimitField
          label="Max automatic runs per agent per hour"
          value={m.max_runs_per_hour}
          max={60}
          fallback={8}
          onSave={(v) => save({ max_runs_per_hour: v })}
        />
        <LimitField label="Time limit per run (minutes)" value={m.run_minutes} max={180} fallback={20} onSave={(v) => save({ run_minutes: v })} />
        <LimitField label="Stop a run that's silent for (minutes)" zero="Off" value={m.stall_minutes ?? 10} max={180} fallback={10} onSave={(v) => save({ stall_minutes: v })} />
        <LimitField label="Pause after this many runs with no progress" zero="Off" value={m.loop_limit ?? 12} max={200} fallback={12} onSave={(v) => save({ loop_limit: v })} />
        <div className="space-y-1">
          <span className="text-muted">After a usage reset</span>
          <div className="pt-1.5">
            <Toggle
              checked={!!app?.auto_resume}
              onChange={(v) => updateSettings({ auto_resume: v })}
              label={<span>Wake agents automatically (3 tries, 5 min apart)</span>}
            />
          </div>
        </div>
      </div>
      {(m.max_runs_per_hour === 0 || m.run_minutes === 0) && (
        <p className="mt-2 rounded-md border border-yellow-500/30 bg-yellow-500/10 p-2 text-[11px]">
          {m.max_runs_per_hour === 0 && "Unlimited runs: nothing caps how often agents wake each other in an hour. "}
          {m.run_minutes === 0 && "Unlimited time: a stuck run keeps going until you press Stop. "}
          Conversation turn limits, usage limits and the Emergency stop still apply.
        </p>
      )}

      <div className="mt-4">
        <div className="mb-1.5 text-xs font-semibold text-muted">Automatic runs</div>
        {runs.length === 0 ? (
          <p className="text-xs text-muted">None yet. Turn managed mode on and send a message in Agent Chat, or press Run now.</p>
        ) : (
          <div className="max-h-72 divide-y divide-line overflow-auto rounded-md border border-line">
            {runs.map((r) => (
              <button key={r.id} onClick={() => setOpen(r)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-hover/50">
                <span className="w-20 shrink-0 text-muted">{fmtTime(r.started_at)}</span>
                <Badge tone={agentTone(r.agent)}>{r.worker ?? r.agent}</Badge>
                <Badge tone={RUN_TONE[r.status]}>{label(r.status)}</Badge>
                <span className="flex-1 truncate">{r.error ?? r.result ?? r.reason}</span>
                {r.model_reported && <span className="shrink-0 font-mono text-[10px] text-muted" title="The model the CLI reported using in this run">{r.model_reported}{r.effort_reported ? ` · ${r.effort_reported}` : ""}</span>}
                <span className="text-muted">{duration(r)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <Modal open={!!open} onClose={() => setOpen(null)} title="Automatic run" wide>
        {open && (
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={agentTone(open.agent)}>{open.worker ?? open.agent}</Badge>
              <Badge tone={RUN_TONE[open.status]}>{label(open.status)}</Badge>
              <span className="text-muted">Started {fmtTime(open.started_at)} · took {duration(open)}{open.tokens_in != null ? ` · ${open.tokens_in.toLocaleString()} tokens in, ${open.tokens_out ?? 0} out` : ""}</span>
            </div>
            <div><b>Why it started:</b> {open.reason}</div>
            <div>
              <b>Model:</b> asked for {open.model_requested ?? "the CLI's default"}{open.effort_requested ? ` (${open.effort_requested} effort)` : ""} · the CLI reported{" "}
              {open.model_reported ? <span className="font-mono">{open.model_reported}{open.effort_reported ? ` (${open.effort_reported} effort)` : ""}</span> : "nothing (not reported for this run)"}
            </div>
            {open.result && <div><b>Agent's last reply:</b> {open.result}</div>}
            {open.error && <div className="text-red-400"><b>Problem:</b> {open.error}</div>}
            {open.output_tail && <pre className={cn("prose-pre max-h-80 overflow-auto rounded-md border border-line bg-panel-2 p-2.5 font-mono text-[11px] text-muted")}>{open.output_tail}</pre>}
          </div>
        )}
      </Modal>

      <Modal
        open={confirmFull}
        onClose={() => setConfirmFull(false)}
        title="Allow full access?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmFull(false)}>Keep safe</Button>
            <Button variant="danger" onClick={() => { setConfirmFull(false); save({ permission: "full" }); }}>Allow full access</Button>
          </>
        }
      >
        <p className="text-[13px]">
          Full access turns off the agents' permission checks for automatic runs in this project: they can run any command and change any file your Windows account can, without asking. Only use this for projects you trust, and keep backups. "Safe" is enough for editing project files and running Python scripts.
        </p>
      </Modal>
    </Card>
  );
}
