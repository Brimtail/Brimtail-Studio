import { useState } from "react";
import { OpenInVsCode } from "../components/OpenInVsCode";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { AppWindow, ChevronRight, File, Folder, Lock, Unlock } from "lucide-react";
import type { FileLock } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, NoProject, Tabs, agentTone, cn, ask } from "../components/ui";

interface Entry { name: string; path: string; dir: boolean; size: number; mtime: string; hidden: boolean }

export default function FilesPage() {
  const { project, go } = useApp();
  const [tab, setTab] = useState<"files" | "locks">("files");
  if (!project) return <NoProject />;
  if (!project.root_path)
    return <Empty title="No folder linked">Link a folder to this project in Projects. The file explorer and terminal only ever access that folder.<div className="mt-3"><Button size="sm" onClick={() => go("projects")}>Open Projects</Button></div></Empty>;
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b border-line px-4 h-11">
        <Tabs value={tab} onChange={setTab} items={[{ value: "files", label: "Files" }, { value: "locks", label: "File locks" }]} />
        <span className="truncate font-mono text-xs text-muted">{project.root_path}</span>
      </div>
      <div className="min-h-0 flex-1">{tab === "files" ? <Explorer /> : <Locks />}</div>
    </div>
  );
}

function Explorer() {
  const { project, go } = useApp();
  const act = useAction();
  const [dir, setDir] = useState("");
  const [file, setFile] = useState<string | null>(null);
  const list = useRpc<Entry[]>("files.list", { project_id: project!.id, path: dir });
  const content = useRpc<{ content: string; binary: boolean; truncated: boolean; size: number }>(file ? "files.read" : null, { project_id: project!.id, path: file });
  const crumbs = dir ? dir.split("/") : [];
  return (
    <PanelGroup direction="horizontal" autoSaveId="files-panels">
      <Panel defaultSize={32} minSize={18}>
        <div className="h-full overflow-auto">
          <div className="flex flex-wrap items-center gap-0.5 border-b border-line px-3 py-2 text-xs">
            <button className="text-accent" onClick={() => setDir("")}>root</button>
            {crumbs.map((c, i) => (
              <span key={i} className="flex items-center"><ChevronRight size={12} className="text-muted" /><button className="text-accent" onClick={() => setDir(crumbs.slice(0, i + 1).join("/"))}>{c}</button></span>
            ))}
          </div>
          {list.error && <p className="p-3 text-xs text-red-400">{list.error}</p>}
          {(list.data ?? []).map((e) => (
            <button key={e.path} onClick={() => (e.dir ? setDir(e.path) : setFile(e.path))} className={cn("flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-hover/60", file === e.path && "bg-hover", e.hidden && "opacity-50")}>
              {e.dir ? <Folder size={14} className="text-accent" /> : <File size={14} className="text-muted" />}
              <span className="flex-1 truncate">{e.name}</span>
              {!e.dir && <span className="text-[11px] text-muted">{(e.size / 1024).toFixed(1)} KB</span>}
            </button>
          ))}
        </div>
      </Panel>
      <PanelResizeHandle className="w-px bg-line hover:bg-accent" />
      <Panel>
        {!file ? <Empty title="Select a file">Read-only view. Agents edit files themselves; locks show who is working on what.</Empty> : (
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-2 border-b border-line px-4 py-1.5 font-mono text-xs">
              <span className="min-w-0 flex-1 truncate">{file}{content.data?.truncated && <Badge tone="yellow" className="ml-2">first 512 KB</Badge>}</span>
              {/\.html?$/i.test(file) && (
                <Button size="sm" title="Show this page in Web Preview" onClick={async () => (await act(() => rpc("preview.open_page", { project_id: project!.id, path: file }))) && go("preview")}>
                  <AppWindow size={13} /> Preview
                </Button>
              )}
              <OpenInVsCode path={file} />
            </div>
            {content.data?.binary ? <Empty title="Binary file">{(content.data.size / 1024).toFixed(1)} KB. Binary files can only be edited by one agent at a time (exclusive lock).</Empty> : (
              <pre className="flex-1 overflow-auto p-4 font-mono text-[12px] leading-relaxed">{content.data?.content}</pre>
            )}
          </div>
        )}
      </Panel>
    </PanelGroup>
  );
}

function Locks() {
  const { project } = useApp();
  const act = useAction();
  const locks = useRpc<FileLock[]>("locks.list", { project_id: project!.id }, ["locks"]);
  return (
    <div className="p-5">
      {(locks.data ?? []).length === 0 ? <Empty icon={<Unlock size={22} />} title="No file locks">Agents lock files before editing them. Binary files (.blend, .rbxl, …) are always exclusive.</Empty> : (
        <div className="divide-y divide-line rounded-md border border-line">
          {locks.data!.map((l) => (
            <div key={l.id} className="flex items-center gap-3 px-3 py-2 text-xs">
              <Lock size={13} className="text-yellow-500" />
              <span className="flex-1 font-mono">{l.path}</span>
              <Badge tone={agentTone(l.agent)}>{l.holder_name ?? l.agent}</Badge>
              <span className="text-muted">{l.reason}</span>
              <span className="text-muted">until {fmtTime(l.expires_at)}</span>
              <Button size="sm" variant="ghost" onClick={async () => (await ask(`Force-release the lock on ${l.path}? The agent may still be editing it.`)) && act(() => rpc("locks.release", { project_id: project!.id, path: l.path }), "Lock released")}>Release</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
