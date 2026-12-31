import { useEffect, useRef, useState } from "react";
import { Square } from "lucide-react";
import { rpc, subscribe } from "../lib/api";
import { useAction, useApp } from "../lib/hooks";
import { Button, Empty, Input, NoProject } from "../components/ui";

interface Line { text: string; kind: "cmd" | "out" | "err" | "info" }
interface Screen { lines: Line[]; running: string | null; history: string[] }

// Each project's screen is kept while Brimtail is open, and keeps filling when you look at another page.
const screens = new Map<string, Screen>();
const EMPTY: Screen = { lines: [], running: null, history: [] };
const watchers = new Set<() => void>();
let listening = false;
const edit = (project: string, f: (s: Screen) => Partial<Screen>) => {
  const cur = screens.get(project) ?? EMPTY;
  screens.set(project, { ...cur, ...f(cur) });
  watchers.forEach((w) => w());
};
const add = (project: string, line: Line) => edit(project, (s) => ({ lines: [...s.lines.slice(-3000), line] }));
function listen() {
  if (listening) return;
  listening = true;
  subscribe((ev) => {
    if (ev.topic !== "terminal" || !ev.project_id) return;
    const d = ev.data as any;
    if (d.exit === undefined) return add(ev.project_id, { text: d.text, kind: d.stream === "stderr" ? "err" : "out" });
    add(ev.project_id, { text: d.stopped === "time" ? "[stopped: it reached the time limit]" : d.stopped ? "[stopped]" : `[exited with code ${d.exit}]`, kind: "info" });
    edit(ev.project_id, (s) => ({ running: s.running === d.id ? null : s.running }));
  });
}

export default function TerminalPage() {
  const { project, go } = useApp();
  const act = useAction();
  const [cmd, setCmd] = useState("");
  const [, redraw] = useState(0);
  const { lines, running, history } = (project && screens.get(project.id)) || EMPTY;
  const [hi, setHi] = useState(-1);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listen();
    const w = () => redraw((n) => n + 1);
    watchers.add(w);
    // A command can still be running from before this window was opened (or have ended unseen).
    if (project) rpc<string | null>("terminal.running", { project_id: project.id }).then((id) => edit(project.id, () => ({ running: id }))).catch(() => {});
    return () => void watchers.delete(w);
  }, [project?.id]);
  // Braces matter: newer browsers return a Promise from scrollIntoView, and returning it
  // from an effect made React crash the whole window when you left this tab.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [lines.length]);

  if (!project) return <NoProject />;
  if (!project.root_path) return <Empty title="No folder linked">Link a folder in Projects to use the terminal. Commands only run inside that folder.<div className="mt-3"><Button size="sm" onClick={() => go("projects")}>Open Projects</Button></div></Empty>;

  const run = async () => {
    if (!cmd.trim() || running) return;
    add(project.id, { text: `PS ${project.root_path}> ${cmd}`, kind: "cmd" });
    edit(project.id, (s) => ({ running: "starting", history: [cmd, ...s.history.filter((x) => x !== cmd)].slice(0, 50) }));
    setHi(-1);
    setCmd("");
    const r = await act(() => rpc<{ id: string }>("terminal.run", { project_id: project.id, command: cmd }));
    // A quick command can be done before its id gets here.
    const still = r ? await rpc<string | null>("terminal.running", { project_id: project.id }).catch(() => null) : null;
    edit(project.id, () => ({ running: still }));
  };

  return (
    <div className="on-dark flex h-full flex-col bg-[#0f0f11]">
      <div className="flex items-center gap-2 border-b border-line px-4 h-10 text-xs text-muted">
        <span>PowerShell · runs in <span className="font-mono">{project.root_path}</span> · time limit applies</span>
        <div className="flex-1" />
        {running && <Button size="sm" variant="danger" onClick={() => rpc("terminal.kill", { id: running })}><Square size={11} /> Stop</Button>}
        <Button size="sm" variant="ghost" onClick={() => edit(project.id, () => ({ lines: [] }))}>Clear</Button>
      </div>
      <div className="flex-1 overflow-auto p-4 font-mono text-[12.5px] leading-relaxed text-zinc-200">
        {lines.length === 0 && <div className="text-zinc-500">Commands you type here run as you, in the project folder. Agents cannot use this terminal.</div>}
        {lines.map((l, i) => (
          <div key={i} className={l.kind === "cmd" ? "text-violet-300" : l.kind === "err" ? "text-red-400" : l.kind === "info" ? "text-zinc-500" : ""} style={{ whiteSpace: "pre-wrap" }}>{l.text}</div>
        ))}
        <div ref={end} />
      </div>
      <div className="flex gap-2 border-t border-line p-3">
        <Input
          className="font-mono"
          placeholder={running ? "Running…" : "Type a command and press Enter"}
          value={cmd}
          disabled={!!running}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") run();
            if (e.key === "ArrowUp" && history.length) { const n = Math.min(hi + 1, history.length - 1); setHi(n); setCmd(history[n]); }
            if (e.key === "ArrowDown" && hi >= 0) {
              const n = Math.min(hi - 1, history.length - 1);
              setHi(n);
              setCmd(n >= 0 ? history[n] : "");
            }
          }}
        />
        <Button variant="primary" onClick={run} disabled={!cmd.trim() || !!running}>Run</Button>
      </div>
    </div>
  );
}
