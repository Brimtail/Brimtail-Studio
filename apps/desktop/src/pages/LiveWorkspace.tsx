// Live Workspace: one screen with the agents' status, the files they're changing (refreshed every
// few seconds), a read-only viewer with "changes since the last snapshot", and the terminal.
import { useEffect, useState } from "react";
import { OpenInVsCode } from "../components/OpenInVsCode";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { Camera, File, Lock, RefreshCw } from "lucide-react";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, NoProject, Tabs, agentTone, cn } from "../components/ui";
import { DiffView, fmtSize, type DiffLine } from "../components/DiffView";
import TerminalPage from "./Terminal";
import { TestBrowserViews } from "../components/TestBrowser";

interface Live {
  snapshot: { id: string; label: string; created_at: string } | null;
  since_snapshot: { added: string[]; modified: string[]; removed: string[]; counts: { added: number; modified: number; removed: number } } | null;
  recent: { path: string; size: number; modified_at: string; change: "added" | "modified" | "unknown" | null; locked_by: string | null; locked_by_name?: string | null }[];
  locks: { path: string; agent: string; holder_name?: string | null; reason: string; since: string }[];
}

const STATE_TONE: Record<string, string> = { running: "green", active: "blue", usage_limited: "red", awaiting_review: "purple", stale: "yellow", stopped: "red", paused: "yellow", idle: "gray", disconnected: "gray" };

export default function LiveWorkspacePage() {
  const { project, go } = useApp();
  const act = useAction();
  const live = useRpc<Live>(project?.root_path ? "workspace.live" : null, { project_id: project?.id }, ["snapshots", "locks"]);
  const monitor = useRpc<any[]>(project ? "agents.monitor" : null, { project_id: project?.id }, ["sessions", "managed", "tasks", "usage"]);
  const [file, setFile] = useState<string | null>(null);
  const [view, setView] = useState<"changes" | "file">("changes");
  const [paused, setPaused] = useState(false);
  // Files change on disk without an event, so poll while the page is open.
  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => document.visibilityState === "visible" && live.reload(), 5000);
    return () => clearInterval(t);
  }, [live.reload, paused]);
  useEffect(() => setFile(null), [project?.id]);
  if (!project) return <NoProject />;
  if (!project.root_path)
    return <Empty title="No folder linked">The Live Workspace watches the project folder. Link one in Projects first.<div className="mt-3"><Button size="sm" onClick={() => go("projects")}>Open Projects</Button></div></Empty>;
  const L = live.data;
  // One chip per agent: its most telling session. Sessions that never called Brimtail aren't shown.
  const RANK = ["running", "active", "usage_limited", "awaiting_review", "stale", "stopped", "paused", "idle", "disconnected"];
  const agents = (["claude", "codex"] as const)
    .map((ag) =>
      (monitor.data ?? [])
        .filter((a) => a.session.agent_id === ag && !a.session.worker && !(a.state === "disconnected" && !a.session.last_activity_at))
        .sort((x, y) => RANK.indexOf(x.state) - RANK.indexOf(y.state) || String(y.session.last_activity_at ?? "").localeCompare(String(x.session.last_activity_at ?? "")))[0],
    )
    .filter(Boolean)
    .concat((monitor.data ?? []).filter((a) => a.session.worker && a.state === "running"));

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 overflow-x-auto border-b border-line px-4 py-2">
        <span className="shrink-0 whitespace-nowrap font-semibold">Live Workspace</span>
        {agents.length === 0 && <span className="text-xs text-muted">No agent connected to this project.</span>}
        {agents.map((a) => (
          <div key={a.session.id} className="flex min-w-0 items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs">
            <span className={cn("h-2 w-2 rounded-full", a.session.agent_id === "claude" ? "bg-[var(--claude)]" : "bg-[var(--codex)]")} />
            <b>{a.session.worker ?? (a.session.agent_id === "claude" ? "Claude" : "Codex")}</b>
            <Badge tone={STATE_TONE[a.state] ?? "gray"}>{label(a.state)}</Badge>
            <span className="max-w-64 truncate text-muted">{a.doing || a.why || ""}</span>
          </div>
        ))}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => setPaused(!paused)} title="Refreshes every 5 seconds">{paused ? "Resume live updates" : "Pause live updates"}</Button>
        <Button size="sm" variant="ghost" onClick={() => live.reload()}><RefreshCw size={13} /></Button>
      </div>
      <TestBrowserViews compact />
      <PanelGroup direction="vertical" autoSaveId="live-v" className="min-h-0 flex-1">
        <Panel defaultSize={68} minSize={30}>
          <PanelGroup direction="horizontal" autoSaveId="live-h">
            <Panel defaultSize={30} minSize={18}>
              <div className="flex h-full flex-col overflow-hidden">
                <div className="border-b border-line px-3 py-2 text-xs">
                  {L?.snapshot ? (
                    <>
                      <div className="text-muted">Since the last snapshot ({fmtTime(L.snapshot.created_at)}):</div>
                      <div className="mt-0.5"><span className="text-yellow-400">{L.since_snapshot!.counts.modified} changed</span> · <span className="text-emerald-400">{L.since_snapshot!.counts.added} new</span> · <span className="text-red-400">{L.since_snapshot!.counts.removed} deleted</span></div>
                    </>
                  ) : (
                    <div className="flex items-center gap-2 text-muted">
                      No snapshot yet, so changes can't be shown.
                      <Button size="sm" onClick={() => act(() => rpc("snapshots.create", { project_id: project.id, label: "Live Workspace baseline" }), "Snapshot saved")}><Camera size={12} /> Take one</Button>
                    </div>
                  )}
                </div>
                <div className="px-3 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted">Recently modified</div>
                <div className="flex-1 overflow-auto">
                  {live.error && <p className="p-3 text-xs text-red-400">{live.error}</p>}
                  {L?.recent.map((f) => (
                    <button key={f.path} onClick={() => setFile(f.path)} className={cn("flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-hover/50", file === f.path && "bg-hover")}>
                      <File size={13} className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
                      {f.locked_by && <span title={`Locked by ${f.locked_by_name ?? f.locked_by}`}><Lock size={11} className={f.locked_by === "claude" ? "text-[var(--claude)]" : "text-[var(--codex)]"} /></span>}
                      {f.change === "added" && <Badge tone="green">new</Badge>}
                      {f.change === "modified" && <Badge tone="yellow">changed</Badge>}
                      <span className="shrink-0 text-[10px] text-muted">{fmtTime(f.modified_at)}</span>
                    </button>
                  ))}
                  {L && L.since_snapshot && L.since_snapshot.removed.length > 0 && (
                    <>
                      <div className="px-3 pt-3 text-[10px] font-semibold uppercase tracking-wider text-muted">Deleted since the snapshot</div>
                      {L.since_snapshot.removed.slice(0, 50).map((p) => (
                        <button key={p} onClick={() => (setFile(p), setView("changes"))} className="flex w-full items-center gap-2 px-3 py-1 text-left text-xs text-red-300 hover:bg-hover/50"><span className="truncate font-mono line-through">{p}</span></button>
                      ))}
                    </>
                  )}
                  {L && L.locks.length > 0 && (
                    <>
                      <div className="px-3 pt-3 text-[10px] font-semibold uppercase tracking-wider text-muted">Locked files</div>
                      {L.locks.map((l) => (
                        <div key={l.path} className="flex items-center gap-2 px-3 py-1 text-xs">
                          <Lock size={11} className="text-yellow-500" />
                          <button className="min-w-0 flex-1 truncate text-left font-mono" onClick={() => setFile(l.path)}>{l.path}</button>
                          <Badge tone={agentTone(l.agent)}>{l.holder_name ?? l.agent}</Badge>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </div>
            </Panel>
            <PanelResizeHandle className="w-px bg-line hover:bg-accent" />
            <Panel minSize={30}>
              {file ? <Viewer path={file} snapshotId={L?.snapshot?.id ?? null} view={view} setView={setView} /> : <Empty title="Pick a file">Its changes since the last snapshot, or the file itself (read-only).</Empty>}
            </Panel>
          </PanelGroup>
        </Panel>
        <PanelResizeHandle className="h-px bg-line hover:bg-accent" />
        <Panel defaultSize={32} minSize={12}>
          <TerminalPage />
        </Panel>
      </PanelGroup>
    </div>
  );
}

function Viewer({ path, snapshotId, view, setView }: { path: string; snapshotId: string | null; view: "changes" | "file"; setView: (v: "changes" | "file") => void }) {
  const { project } = useApp();
  const mode = snapshotId ? view : "file";
  const content = useRpc<{ content: string; binary: boolean; truncated: boolean; size: number }>(mode === "file" ? "files.read" : null, { project_id: project!.id, path });
  const diff = useRpc<{ binary: boolean; lines: DiffLine[]; added: number; removed: number; in_from: boolean; in_to: boolean }>(
    mode === "changes" ? "snapshots.file_diff" : null,
    { project_id: project!.id, from: snapshotId, path },
  );
  // Refresh with the file list.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && (mode === "file" ? content.reload() : diff.reload()), 5000);
    return () => clearInterval(t);
  }, [mode, content.reload, diff.reload]);
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-line px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{path}</span>
        {snapshotId && <Tabs value={view} onChange={setView} items={[{ value: "changes", label: "Changes" }, { value: "file", label: "File" }]} />}
        <OpenInVsCode path={path} text="VS Code" />
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {mode === "changes" ? (
          !diff.data ? <p className="p-3 text-xs text-muted">{diff.error ?? "Loading…"}</p> : diff.data.binary ? <p className="p-3 text-xs text-muted">Binary file: no line diff.</p> : (
            <>
              <div className="px-3 py-1.5 text-xs text-muted">
                {!diff.data.in_from ? "New since the snapshot." : !diff.data.in_to ? "Deleted since the snapshot." : <><span className="text-emerald-400">+{diff.data.added}</span> <span className="text-red-400">−{diff.data.removed}</span> since the snapshot</>}
              </div>
              <DiffView lines={diff.data.lines} empty="No changes since the snapshot." />
            </>
          )
        ) : content.error ? <p className="p-3 text-xs text-red-400">{content.error}</p> : content.data?.binary ? <p className="p-3 text-xs text-muted">Binary file, {fmtSize(content.data.size)}.</p> : (
          <pre className="p-3 font-mono text-[12px] leading-relaxed">
            {(content.data?.content ?? "").split("\n").map((l, i) => <div key={i} className="flex"><span className="w-10 shrink-0 select-none pr-3 text-right text-muted/60">{i + 1}</span><span className="whitespace-pre-wrap break-all">{l || " "}</span></div>)}
          </pre>
        )}
      </div>
    </div>
  );
}
