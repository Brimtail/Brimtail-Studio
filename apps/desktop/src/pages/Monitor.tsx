import UsageSaving from "../components/UsageSaving";
import { useEffect, useState } from "react";
import { Check, Circle, Eraser, Square, Trash2 } from "lucide-react";
import type { AdapterInfo, Handoff } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Modal, PageHeader, agentTone, statusTone, ask } from "../components/ui";
import { SignInStatus, useAgentSetup } from "../components/SignIn";
import { type CliJob, PKG } from "../lib/tools";
import ManagedPanel from "./ManagedPanel";

function Since({ iso }: { iso: string | null }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return <>—</>;
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  return <>{s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`} ago</>;
}

const STATE: Record<string, { label: string; tone: string }> = {
  running: { label: "Running now", tone: "blue" },
  active: { label: "Active", tone: "green" },
  awaiting_review: { label: "Awaiting review", tone: "purple" },
  usage_limited: { label: "Out of usage", tone: "red" },
  idle: { label: "Idle", tone: "gray" },
  stale: { label: "Stale", tone: "yellow" },
  stopped: { label: "Stopped by you", tone: "red" },
  paused: { label: "Paused", tone: "yellow" },
  disconnected: { label: "Disconnected", tone: "gray" },
};

/** The handoff's steps as a checklist. */
function HandoffStages({ h }: { h: Handoff }) {
  return (
    <ol className="space-y-1.5">
      {(h.stages ?? []).map((st) => (
        <li key={st.name} className="flex items-start gap-2">
          {st.done ? <Check size={14} className="mt-0.5 shrink-0 text-emerald-400" /> : <Circle size={14} className="mt-0.5 shrink-0 text-muted" />}
          <div className="min-w-0">
            <div className={st.done ? "" : "text-muted"}>{st.name}{st.at && <span className="ml-2 text-[11px] text-muted">{fmtTime(st.at)}</span>}</div>
            {st.detail && <div className="text-[11px] text-muted">{st.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

interface CliUpdate { agent: string; installed: string | null; latest: string | null; outdated: boolean; checked_at: string | null }

/** How long a finished install or update stays on screen. */
const JOB_SHOWN_MS = 10_000;

/** The two command-line tools, with Install / Uninstall buttons and a live installer log. */
function CliTools({ adapters, setup, onChanged }: { adapters: AdapterInfo[]; setup: ReturnType<typeof useAgentSetup>; onChanged: () => void }) {
  const act = useAction();
  const job = useRpc<CliJob | null>("agents.cli_job", {}, ["integrations"]);
  const [confirm, setConfirm] = useState<{ agent: AdapterInfo; action: "install" | "uninstall" } | null>(null);
  const updates = useRpc<CliUpdate[]>("agents.updates", {}, ["integrations"]);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    const r = await act(() => rpc<CliUpdate[]>("agents.check_updates"));
    if (r) updates.setData(r);
    setChecking(false);
  };
  const running = !!job.data && !job.data.done;
  // "Finished." and its log go away by themselves; a failure stays so you can read it.
  const [, redraw] = useState(0);
  const okAt = job.data?.done && job.data.ok ? Date.parse(job.data.finished_at ?? "") || 0 : null;
  const fadeJob = okAt !== null && Date.now() - okAt >= JOB_SHOWN_MS;
  useEffect(() => {
    if (okAt === null || fadeJob) return;
    const t = setTimeout(() => redraw((n) => n + 1), Math.max(0, okAt + JOB_SHOWN_MS - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [okAt, fadeJob]);
  // Re-check what's installed once a job finishes.
  useEffect(() => {
    if (!job.data?.done) return;
    onChanged();
    void setup.check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.data?.done]);

  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        {adapters.map((a) => {
          const mine = job.data?.agent === a.id ? job.data : null;
          const account = setup.found.data?.find((x) => x.agent === a.id && x.installed);
          const up = updates.data?.find((u) => u.agent === a.id);
          return (
            <div key={a.id} className="rounded-lg border border-line bg-panel p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={agentTone(a.id)}>{a.name}</Badge>
                <Badge tone={a.installed ? "green" : "gray"}>{a.installed ? `CLI ${a.version ?? "installed"}` : "CLI not installed"}</Badge>
                {account && <Badge tone={account.signed_in ? "green" : account.signed_in === false ? "yellow" : "gray"}>{account.signed_in ? "Signed in" : account.signed_in === false ? "Not signed in" : "Sign-in unknown"}</Badge>}
                <div className="ml-auto flex items-center gap-2">
                {account && !account.signed_in && <Button size="sm" variant="primary" disabled={running} onClick={() => setup.signIn(account)}>Sign in</Button>}
                {a.installed ? (
                  <Button size="sm" variant="ghost" className="text-red-400" disabled={running} onClick={() => setConfirm({ agent: a, action: "uninstall" })}>Uninstall</Button>
                ) : (
                  <Button size="sm" variant="primary" disabled={running} onClick={() => setConfirm({ agent: a, action: "install" })}>Install</Button>
                )}
                </div>
              </div>
              <p className="mt-2 text-xs text-muted">{a.notes}</p>
              {account && <SignInStatus a={account} setup={setup} className="mt-1.5 text-xs text-muted" />}
              {a.installed && up?.outdated && !(mine && !mine.done) && (
                <div className="mt-2 flex items-center gap-2 rounded-md border border-yellow-500/40 bg-yellow-500/10 px-2.5 py-2 text-xs">
                  <span className="flex-1">Version {up.latest} is out (you have {up.installed}). An old version can mean older models.</span>
                  <Button size="sm" variant="primary" disabled={running} title={`Runs npm install -g ${PKG[a.id]}@latest, the official package`} onClick={() => act(() => rpc("agents.cli_update", { agent: a.id })).then(() => job.reload())}>Update</Button>
                </div>
              )}
              {a.installed && up && !up.outdated && (
                <div className="mt-1.5 flex items-center gap-2 text-[11px] text-muted">
                  {up.latest ? `Up to date (checked ${fmtTime(up.checked_at)}).` : up.checked_at ? "Couldn't check for updates (offline?)." : "Not checked for updates yet."}
                  <button className="text-accent hover:underline" disabled={checking} onClick={check}>{checking ? "Checking…" : "Check now"}</button>
                </div>
              )}
              {mine && !fadeJob && (
                <div className="mt-2">
                  <div className="mb-1 text-[11px]">
                    {!mine.done ? <span className="text-accent">{mine.action === "install" ? "Installing" : mine.action === "update" ? "Updating" : "Uninstalling"}… this can take a minute.</span> : mine.ok ? <span className="text-emerald-400">Finished.</span> : <span className="text-red-400">It didn't work; see the log.</span>}
                  </div>
                  <pre className="prose-pre max-h-40 overflow-auto rounded-md border border-line bg-panel-2 p-2 font-mono text-[11px] text-muted">{mine.lines.slice(-60).join("\n")}</pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <Modal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={confirm ? `${confirm.action === "install" ? "Install" : "Uninstall"} the ${confirm.agent.name} command-line tool?` : ""}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>Cancel</Button>
            <Button
              variant={confirm?.action === "uninstall" ? "danger" : "primary"}
              onClick={() => {
                const c = confirm!;
                setConfirm(null);
                act(() => rpc(c.action === "install" ? "agents.cli_install" : "agents.cli_uninstall", { agent: c.agent.id })).then(() => job.reload());
              }}
            >
              {confirm?.action === "install" ? "Install" : "Uninstall"}
            </Button>
          </>
        }
      >
        {confirm?.action === "install" ? (
          <div className="space-y-2 text-[13px]">
            <p>This runs <span className="font-mono text-xs">npm install -g {PKG[confirm.agent.id]}@latest</span>, the official package, into your user folder (no admin needed).</p>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
              <li>It's free and uses your existing {confirm.agent.id === "codex" ? "ChatGPT/Codex" : "Claude"} subscription. The first time you use it, it asks you to sign in.</li>
              <li>Your {confirm.agent.name} desktop app keeps working exactly as before.</li>
              <li>Needed for managed mode (Brimtail Studio waking agents automatically).</li>
            </ul>
          </div>
        ) : confirm ? (
          <div className="space-y-2 text-[13px]">
            <p>This runs <span className="font-mono text-xs">npm uninstall -g {PKG[confirm.agent.id]}</span> and removes the command-line tool completely.</p>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
              <li>
                It does <b>not</b> delete the <span className="font-mono">{confirm.agent.id === "codex" ? ".codex" : ".claude"}</span> settings folder in your user folder: the {confirm.agent.name} desktop app uses it too (your chats and sign-in).
              </li>
              <li>Managed mode for {confirm.agent.name} stops working until you install it again. Attached mode (chatting in the desktop app) keeps working.</li>
            </ul>
          </div>
        ) : null}
      </Modal>
    </>
  );
}

export default function MonitorPage() {
  const { project } = useApp();
  const act = useAction();
  const [scope, setScope] = useState<"project" | "all">("project");
  const mon = useRpc<any[]>("agents.monitor", { project_id: scope === "project" ? project?.id : undefined }, ["sessions", "tasks", "messages", "usage", "handoffs", "locks"]);
  const adapters = useRpc<AdapterInfo[]>("agents.detect");
  const setup = useAgentSetup();
  const handoffs = useRpc<Handoff[]>(project ? "handoffs.list" : null, { project_id: project?.id }, ["handoffs"]);
  const [viewHandoff, setViewHandoff] = useState<Handoff | null>(null);
  const [showOld, setShowOld] = useState(false);
  const old = (mon.data ?? []).filter((m) => m.old);
  const cards = (mon.data ?? []).filter((m) => !m.old || showOld);

  return (
    <div>
      <PageHeader
        title="Agent Monitor"
        subtitle="Statuses come only from real agent reports and calls. Nothing here is simulated."
        actions={<Button size="sm" variant="ghost" onClick={() => setScope(scope === "project" ? "all" : "project")}>{scope === "project" ? "Show all projects" : "This project only"}</Button>}
      />
      <div className="space-y-5 p-6">
        <CliTools adapters={adapters.data ?? []} setup={setup} onChanged={adapters.reload} />
        <ManagedPanel accounts={setup.found.data} />
        <UsageSaving />

        {(mon.data ?? []).length === 0 ? (
          <Card title="Sessions"><Empty title="No authorized sessions">Authorize a session in Projects. Once an agent connects and calls the studio, its live status appears here.</Empty></Card>
        ) : (
          <div className="grid grid-cols-2 gap-4">
            {cards.map((m) => (
              <Card
                key={m.session.id}
                title={<span className="flex items-center gap-2"><Badge tone={agentTone(m.session.agent_id)}>{m.session.worker ? "worker" : m.session.agent_id}</Badge>{m.session.label || m.session.id}</span>}
                action={
                  <span className="flex items-center gap-1.5">
                    <span title={m.why}><Badge tone={STATE[m.state]?.tone ?? "gray"}>{STATE[m.state]?.label ?? m.state}</Badge></span>
                    {m.worker_id && (
                      <Button size="sm" variant="danger" title="Stop this worker. Its job goes back to its main AI." onClick={() => act(() => rpc("workers.stop", { project_id: m.session.project_id, id: m.worker_id }), "Stopping")}>
                        <Square size={11} /> Stop
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      title="Forget its leftover status, activity, files in progress and old blockers (tasks, locks and messages are kept)"
                      onClick={() => act(() => rpc("sessions.clear", { id: m.session.id }), "Cleared").then(() => mon.reload())}
                    >
                      <Eraser size={12} /> Clear
                    </Button>
                    {m.old && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-red-400"
                        title="Switch off this session's key and take it off this page. Its messages, tasks and memories stay."
                        onClick={async () => (await ask(`Remove this ${m.session.agent_id} session (${m.project_name})? Its key stops working; everything it made stays.`)) && act(() => rpc("sessions.revoke", { id: m.session.id }), "Session removed").then(() => mon.reload())}
                      >
                        <Trash2 size={12} /> Remove
                      </Button>
                    )}
                  </span>
                }
              >
                {m.state === "stale" && <div className="mb-2 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-2 text-[11px]">{m.why}. Use Clear if it's finished.</div>}
                <dl className="grid grid-cols-[130px_1fr] gap-x-3 gap-y-1.5 text-xs">
                  <dt className="text-muted">Project</dt><dd>{m.project_name}</dd>
                  <dt className="text-muted">Status</dt><dd>{STATE[m.state]?.label ?? label(m.state)} <span className="text-muted">· {m.why}</span></dd>
                  <dt className="text-muted">Current task</dt><dd>{m.current_task ? `${m.current_task.title} (${label(m.current_task.status)})` : "—"}</dd>
                  <dt className="text-muted">Activity</dt><dd>{m.doing || "—"}</dd>
                  <dt className="text-muted">Last completed</dt><dd>{m.last_completed ? `${m.last_completed.title} · ${fmtTime(m.last_completed.created_at)}` : "—"}</dd>
                  <dt className="text-muted">Files in progress</dt><dd className="font-mono text-[11px]">{m.session.files_in_progress.join(", ") || "—"}</dd>
                  <dt className="text-muted">Locks held</dt><dd className="font-mono text-[11px]">{m.locks.join(", ") || "—"}</dd>
                  <dt className="text-muted">Connected</dt><dd>{fmtTime(m.session.connected_at)}</dd>
                  <dt className="text-muted">Last heartbeat</dt><dd><Since iso={m.session.last_activity_at} /></dd>
                  <dt className="text-muted">Pending messages</dt><dd>{m.pending_messages}</dd>
                  <dt className="text-muted">Blockers</dt><dd>{m.blockers.length ? m.blockers.map((b: any) => <div key={b.id} className="text-red-400">{b.body.slice(0, 120)}</div>) : "—"}</dd>
                  <dt className="text-muted">Usage</dt><dd>{m.usage.percent_remaining === null ? "Unknown" : `${m.usage.percent_remaining}% left (${m.usage.tightest})`} <Badge tone={statusTone(m.usage.level)}>{label(m.usage.level)}</Badge></dd>
                  <dt className="text-muted">Last checkpoint</dt><dd>{m.last_checkpoint ? `${m.last_checkpoint.summary.slice(0, 60)} · ${fmtTime(m.last_checkpoint.created_at)}` : "—"}</dd>
                  <dt className="text-muted">Handoff</dt><dd>{m.handoff ? <>{m.handoff.from_agent} → {m.handoff.to_agent} <Badge tone={statusTone(m.handoff.status)}>{m.handoff.status}</Badge></> : "—"}</dd>
                </dl>
              </Card>
            ))}
          </div>
        )}

        {old.length > 0 && (
          <button className="text-xs text-muted hover:text-fg" onClick={() => setShowOld(!showOld)}>
            {showOld ? "Hide old sessions" : `Show ${old.length} old session${old.length === 1 ? "" : "s"} (never used, or quiet for over a week)`}
          </button>
        )}

        {project && (
          <Card title={`Handoffs in ${project.name}`}>
            {(handoffs.data ?? []).length === 0 ? <p className="text-xs text-muted">No handoffs yet. They're created when an agent hands off work or hits its usage limit.</p> : (
              <div className="divide-y divide-line">
                {handoffs.data!.map((h) => (
                  <div key={h.id} className="flex items-center gap-2 py-2 text-xs">
                    <Badge tone={agentTone(h.from_agent)}>{h.from_agent}</Badge>→<Badge tone={agentTone(h.to_agent)}>{h.to_agent}</Badge>
                    <span className="flex-1 truncate">{h.reason || "(no reason)"}</span>
                    <Badge tone={statusTone(h.status)}>{h.status}</Badge>
                    <span className="text-[11px] text-muted" title={(h.stages ?? []).filter((x) => x.done).map((x) => x.name).join(" → ")}>{(h.stages ?? []).filter((x) => x.done).length}/{h.stages?.length ?? 6} steps</span>
                    <span className="text-muted">{fmtTime(h.created_at)}</span>
                    <Button size="sm" variant="ghost" onClick={() => setViewHandoff(h)}>View</Button>
                    {h.status === "pending" && <Button size="sm" variant="ghost" onClick={() => act(() => rpc("handoffs.set_status", { project_id: project.id, id: h.id, status: "cancelled" }), "Handoff cancelled")}>Cancel</Button>}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-red-400"
                      title="Delete permanently"
                      onClick={async () => (await ask("Permanently delete this handoff? It also disappears from the Knowledge Graph.")) && act(() => rpc("handoffs.delete", { project_id: project.id, id: h.id }), "Handoff deleted")}
                    >
                      <Trash2 size={13} />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        )}
      </div>
      <Modal open={!!viewHandoff} onClose={() => setViewHandoff(null)} title="Handoff package" wide>
        {viewHandoff && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-md border border-line p-2.5"><div className="mb-1.5 font-semibold">Steps</div><HandoffStages h={viewHandoff} /></div>
              <div className="space-y-2 rounded-md border border-line p-2.5">
                <div className="font-semibold">Recommended next action</div>
                <div>{viewHandoff.package.recommended_next_action ?? "—"}</div>
                {!!viewHandoff.package.required_reviews?.length && (
                  <div><div className="font-semibold">Reviews waiting</div>{viewHandoff.package.required_reviews.map((r) => <div key={r.id}>{r.title} <span className="text-muted">· {r.reviewer}</span></div>)}</div>
                )}
                {viewHandoff.validation && (
                  <div className="space-y-0.5">
                    <div className="font-semibold">What the receiving agent checked</div>
                    <div>Files: {viewHandoff.validation.files_checked.join(", ") || "none listed"}</div>
                    {viewHandoff.validation.missing_files.length > 0 && <div className="text-red-400">Missing from the folder: {viewHandoff.validation.missing_files.join(", ")}</div>}
                    <div>Tests: {viewHandoff.validation.tests}</div>
                    <div>First: {viewHandoff.validation.next_action}</div>
                    {viewHandoff.validation.concerns.length > 0 && <div className="text-yellow-400">Questions: {viewHandoff.validation.concerns.join(" · ")}</div>}
                  </div>
                )}
              </div>
            </div>
            {viewHandoff.review_notes && <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5"><b>Receiving agent's review:</b> {viewHandoff.review_notes}</div>}
            <pre className="prose-pre max-h-[55vh] overflow-auto rounded-md border border-line bg-panel-2 p-3 font-mono text-[11.5px]">{JSON.stringify(viewHandoff.package, null, 2)}</pre>
          </div>
        )}
      </Modal>
    </div>
  );
}
