// Browser preview for web projects: start the project's dev server and watch the page live while the
// agents work. Local addresses only.
import { useEffect, useRef, useState } from "react";
import { ExternalLink, Monitor, Play, RefreshCw, Smartphone, Square, Tablet, TerminalSquare } from "lucide-react";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { TestBrowserViews } from "../components/TestBrowser";
import { Badge, Button, Empty, Input, NoProject, Select, cn } from "../components/ui";

interface Status {
  config: { command: string; url: string };
  running: boolean;
  started_at: string | null;
  exit: number | null;
  url: string | null;
  detected_url: string | null;
  hint: string | null;
  stopped_by_user?: boolean;
  url_found_at?: string | null;
  /** Running, but its page doesn't answer (with the likely reason). */
  problem?: string | null;
  log: string[];
  /** A plain HTML file being shown, without a dev server. */
  page?: { path: string; url: string } | null;
}

const SIZES = { desktop: null, tablet: 820, phone: 390 } as const;

export default function PreviewPage() {
  const { project, go } = useApp();
  const act = useAction();
  const st = useRpc<Status>(project ? "preview.status" : null, { project_id: project?.id }, ["preview", "halt"]);
  const pages = useRpc<{ pages: string[]; target: { kind: "page" | "server"; command?: string } | null }>(project?.root_path ? "preview.pages" : null, { project_id: project?.id }, ["tasks", "locks"]);
  const page = st.data?.page ?? null;
  const needsServer = pages.data?.target?.kind === "server" ? pages.data.target.command! : null;
  const [cmd, setCmd] = useState("");
  const [addr, setAddr] = useState("");
  const [size, setSize] = useState<keyof typeof SIZES>("desktop");
  const [showLog, setShowLog] = useState(false);
  const [key, setKey] = useState(0);
  const logEnd = useRef<HTMLDivElement>(null);
  const d = st.data;
  useEffect(() => {
    setCmd(d?.config.command ?? "");
    setAddr(d?.config.url ?? "");
  }, [d?.config.command, d?.config.url]);
  useEffect(() => {
    logEnd.current?.scrollIntoView({ block: "end" });
  }, [d?.log.length, showLog]);
  // It stopped with an error: show the output so the reason is visible.
  useEffect(() => {
    if (d?.exit) setShowLog(true);
  }, [d?.exit, d?.started_at]);
  // Load the page once the server is actually up: when its address changes, or when this run prints
  // it (the same address as last time still means a new server, so reload then, not at Start).
  useEffect(() => {
    if (d?.url) setKey((k) => k + 1);
  }, [d?.url, d?.url_found_at]);

  if (!project) return <NoProject />;
  if (!project.root_path)
    return <Empty title="No folder linked">The preview runs the project's dev server in its folder. Link one in Projects first.<div className="mt-3"><Button size="sm" onClick={() => go("projects")}>Open Projects</Button></div></Empty>;

  const save = (patch: Partial<Status["config"]>) => act(() => rpc("preview.config", { project_id: project.id, patch }), "Saved");
  const width = SIZES[size];
  const openPage = (path: string) => act(() => rpc("preview.open_page", { project_id: project.id, path })).then(() => setKey((k) => k + 1));
  const start = async (command: string) => {
    if (command !== (d?.config.command ?? "")) await save({ command });
    act(() => rpc("preview.start", { project_id: project.id }));
  };
  const list = pages.data?.pages ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <span className="font-semibold">Preview</span>
        {page ? <Badge tone="green">Showing {page.path}</Badge> : d?.running ? <Badge tone="green">Server running</Badge> : d?.exit != null ? (d.exit ? <Badge tone="red">Stopped with an error (code {d.exit})</Badge> : <Badge>Stopped</Badge>) : <Badge>Not started</Badge>}
        <div className="flex items-center gap-1">
          <Input className="h-8 w-56 font-mono text-xs" placeholder="Dev server command, e.g. npm run dev" value={cmd} onChange={(e) => setCmd(e.target.value)} onBlur={() => cmd !== (d?.config.command ?? "") && save({ command: cmd })} title="Runs in PowerShell in the project folder, as you. Only you can set it." />
          {d?.running ? (
            <Button size="sm" variant="danger" onClick={() => act(() => rpc("preview.stop", { project_id: project.id }))}><Square size={12} /> Stop</Button>
          ) : (
            <Button size="sm" variant="primary" disabled={!cmd.trim()} onClick={() => start(cmd)}>
              <Play size={12} /> Start
            </Button>
          )}
        </div>
        <Input
          className="h-8 w-60 font-mono text-xs"
          placeholder={d?.detected_url ?? "Address (found automatically)"}
          value={addr}
          onChange={(e) => setAddr(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
          onBlur={() => addr !== (d?.config.url ?? "") && save({ url: addr })}
          title="Leave empty to use the address the server prints. Only local addresses (localhost / 127.0.0.1)."
        />
        {(list.length > 0 || page) && (
          <Select className="h-8 w-44 text-xs" title="Show one of this project's HTML pages. No server or command needed." value={page?.path ?? ""} onChange={(e) => (e.target.value ? openPage(e.target.value) : act(() => rpc("preview.close_page", { project_id: project.id })))}>
            <option value="">{page ? "Close this page" : "Open a page…"}</option>
            {[...new Set([...(page ? [page.path] : []), ...list])].map((f) => <option key={f} value={f}>{f}</option>)}
          </Select>
        )}
        <div className="flex-1" />
        <div className="flex rounded-md border border-line">
          {([["desktop", Monitor], ["tablet", Tablet], ["phone", Smartphone]] as const).map(([k, Icon]) => (
            <button key={k} title={k} onClick={() => setSize(k)} className={cn("px-2 py-1.5", size === k ? "bg-hover text-fg" : "text-muted hover:text-fg")}><Icon size={14} /></button>
          ))}
        </div>
        <Button size="sm" variant="ghost" title="Reload the page" onClick={() => setKey((k) => k + 1)}><RefreshCw size={13} /></Button>
        {d?.url && <Button size="sm" variant="ghost" title="Open in your browser" onClick={() => window.open(d.url!, "_blank")}><ExternalLink size={13} /></Button>}
        <Button size="sm" variant={showLog ? "default" : "ghost"} title="Server output" onClick={() => setShowLog(!showLog)}><TerminalSquare size={13} /> Output</Button>
      </div>
      {d?.running && d.problem && (
        <div className="flex items-start gap-2 border-b border-yellow-500/30 bg-yellow-500/10 px-4 py-2 text-xs">
          <span className="font-semibold text-yellow-400">Not answering:</span>
          <span>{d.problem}</span>
        </div>
      )}
      {d && !d.running && d.hint && !page && (
        <div className="flex items-start gap-2 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs">
          <span className="font-semibold text-red-400">Why it stopped:</span>
          <span>{d.hint}</span>
        </div>
      )}
      <TestBrowserViews />
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-auto bg-panel-2/40">
          {d?.url && (page || !(d.running && !d.url_found_at && !d.config.url)) ? (
            <div className="relative flex h-full justify-center">
              {!page && !d.running && d.exit != null && (
                // The server is off: what's on screen is a leftover copy, so say so.
                <div className="absolute inset-0 z-10 grid place-items-center bg-bg/70 backdrop-grayscale">
                  <div className="rounded-lg border border-line bg-panel px-4 py-3 text-center text-sm shadow-lg">
                    <div className="font-semibold">Server stopped</div>
                    <div className="mt-0.5 text-xs text-muted">This is the last page it showed. Press Start to run it again.</div>
                  </div>
                </div>
              )}
              <iframe
                key={key}
                src={d.url}
                title="Web preview"
                className={cn("h-full border-0 bg-white", width ? "rounded-md shadow-lg ring-1 ring-line" : "w-full")}
                style={width ? { width } : undefined}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
              />
            </div>
          ) : (
            <Empty title={d?.running ? "Waiting for the server's address…" : "Nothing to show yet"}>
              {d?.running
                ? "The page appears as soon as the server prints its local address. If it never does, type the address above."
                : needsServer ? (
                  <div>
                    This project has its own dev server.
                    <div className="mt-3"><Button variant="primary" onClick={() => start(needsServer)}><Play size={13} /> Start it ({needsServer})</Button></div>
                  </div>
                ) : list.length ? (
                  <div>
                    No server needed: open a page straight from the project's folder.
                    <div className="mt-3 flex flex-wrap justify-center gap-2">
                      {list.slice(0, 4).map((f, i) => <Button key={f} variant={i === 0 ? "primary" : "default"} onClick={() => openPage(f)}>Open {f}</Button>)}
                    </div>
                  </div>
                ) : "This folder has no HTML page yet. Once an agent makes one, you can open it here with one click. For a project with its own dev server, type its command above (for example npm run dev) and press Start."}
            </Empty>
          )}
        </div>
        {showLog && (
          <div className="h-48 shrink-0 overflow-auto border-t border-line on-dark bg-[#0f0f11] p-3 font-mono text-[11.5px] leading-relaxed text-zinc-300">
            {d?.started_at && <div className="text-zinc-500">PS {project.root_path}&gt; {d.config.command} · started {fmtTime(d.started_at)}</div>}
            {(d?.log ?? []).map((l, i) => <div key={i} style={{ whiteSpace: "pre-wrap" }}>{l}</div>)}
            <div ref={logEnd} />
          </div>
        )}
      </div>
    </div>
  );
}
