// Time Machine: snapshots of the project folder plus task and memory state, without git.
// Compare any snapshot with now (or another snapshot), preview file changes, and restore
// single files, everything, tasks or memories. A "before restore" snapshot is always taken first.
import { useEffect, useState } from "react";
import { Camera, Copy, History, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import type { Snapshot, SnapshotCompare } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Field, Input, Modal, NoProject, PageHeader, Select, Toggle, cn, ask, note } from "../components/ui";
import { DiffView, fmtSize, type DiffLine } from "../components/DiffView";

const KIND_TONE: Record<string, string> = { manual: "purple", checkpoint: "blue", auto: "gray", scheduled: "gray", before_restore: "yellow" };
const KIND_LABEL: Record<string, string> = { manual: "Manual", checkpoint: "Checkpoint", auto: "Automatic", scheduled: "Scheduled", before_restore: "Before restore" };

export default function TimeMachinePage() {
  const { project, go } = useApp();
  const act = useAction();
  const list = useRpc<{ snapshots: Snapshot[]; settings: { auto_on_checkpoint: boolean; keep_auto: number } }>(project?.root_path ? "snapshots.list" : null, { project_id: project?.id }, ["snapshots"]);
  const [sel, setSel] = useState<string | null>(null);
  const [labelText, setLabelText] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setSel(null), [project?.id]);
  if (!project) return <NoProject />;
  if (!project.root_path)
    return <Empty title="No folder linked">The Time Machine copies the project folder. Link one in Projects first.<div className="mt-3"><Button size="sm" onClick={() => go("projects")}>Open Projects</Button></div></Empty>;
  const snaps = list.data?.snapshots ?? [];
  const st = list.data?.settings;
  const take = async () => {
    setBusy(true);
    await act(() => rpc<Snapshot>("snapshots.create", { project_id: project.id, label: labelText }), "Snapshot saved").then((r) => r && (setSel(r.id), setLabelText("")));
    setBusy(false);
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Time Machine"
        subtitle="Snapshots of the project's files and its task and memory state, stored on this PC (no git). Agents' checkpoints take one automatically. Restoring always saves the current state first."
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex w-80 shrink-0 flex-col border-r border-line">
          <div className="space-y-2 border-b border-line p-3">
            <div className="flex gap-2">
              <Input placeholder="Label (optional)" value={labelText} onChange={(e) => setLabelText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && take()} />
              <Button variant="primary" onClick={take} disabled={busy}><Camera size={14} /> {busy ? "Saving…" : "Snapshot"}</Button>
            </div>
            {st && (
              <div className="space-y-2 text-xs">
                <Toggle checked={st.auto_on_checkpoint} onChange={(v) => act(() => rpc("snapshots.settings", { project_id: project.id, patch: { auto_on_checkpoint: v } }))} label="Snapshot whenever an agent saves a checkpoint" />
                <div className="flex items-center gap-2 text-muted">
                  Keep
                  <Input type="number" className="h-7 w-16" defaultValue={st.keep_auto} onBlur={(e) => Number(e.target.value) !== st.keep_auto && act(() => rpc("snapshots.settings", { project_id: project.id, patch: { keep_auto: Number(e.target.value) } }))} />
                  automatic ones, spread over the project's life
                </div>
              </div>
            )}
          </div>
          <div className="flex-1 overflow-auto">
            {snaps.length === 0 && <p className="p-4 text-xs text-muted">No snapshots yet. Take one now, or they appear when agents save checkpoints.</p>}
            {snaps.map((s, i) => (
              <button key={s.id} onClick={() => setSel(s.id)} className={cn("relative flex w-full gap-3 px-3 py-2.5 text-left hover:bg-hover/50", sel === s.id && "bg-hover")}>
                <div className="relative flex w-3 justify-center">
                  <span className={cn("mt-1.5 h-2.5 w-2.5 rounded-full", s.kind === "before_restore" ? "bg-yellow-500" : s.kind === "manual" ? "bg-accent" : "bg-[var(--codex)]")} />
                  {i < snaps.length - 1 && <span className="absolute top-5 bottom-[-14px] w-px bg-line" />}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">{s.label}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                    <Badge tone={KIND_TONE[s.kind]}>{KIND_LABEL[s.kind]}</Badge>
                    <span>{fmtTime(s.created_at)}</span>
                    <span>{s.file_count} files · {fmtSize(s.total_size)}</span>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0 flex-1 overflow-auto">
          {sel ? <SnapshotView id={sel} all={snaps} onGone={() => setSel(null)} /> : <Empty icon={<History size={22} />} title="Pick a snapshot">See what changed since then, preview file differences, and restore.</Empty>}
        </div>
      </div>
    </div>
  );
}

interface Detail { snapshot: Snapshot; files: { path: string; size: number }[]; skipped: { path: string; reason: string }[]; tasks: { id: string; title: string; status: string; assigned_agent: string | null }[]; memory_count: number }

function SnapshotView({ id, all, onGone }: { id: string; all: Snapshot[]; onGone: () => void }) {
  const { project } = useApp();
  const act = useAction();
  const [to, setTo] = useState("current");
  const [file, setFile] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [restoring, setRestoring] = useState(false);
  const [exporting, setExporting] = useState(false);
  const detail = useRpc<Detail>("snapshots.detail", { project_id: project!.id, id }, ["snapshots"]);
  const cmp = useRpc<SnapshotCompare>("snapshots.compare", { project_id: project!.id, from: id, to }, ["snapshots"]);
  // Files change on disk without telling Brimtail: re-compare when you come back to the window.
  useEffect(() => {
    const again = () => to === "current" && cmp.reload();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [to, cmp.reload]);
  const diff = useRpc<{ binary: boolean; lines: DiffLine[]; added: number; removed: number; in_from: boolean; in_to: boolean }>(
    file ? "snapshots.file_diff" : null,
    { project_id: project!.id, from: id, path: file, to },
  );
  useEffect(() => {
    setFile(null);
    setPicked([]);
    setTo("current");
  }, [id]);
  const d = detail.data;
  if (detail.error) return <Empty title="Not available">{detail.error}</Empty>;
  if (!d) return null;
  const c = cmp.data;
  const rows: { path: string; change: "modified" | "added" | "removed" }[] = c
    ? [...c.modified.map((p) => ({ path: p, change: "modified" as const })), ...c.removed.map((p) => ({ path: p, change: "removed" as const })), ...c.added.map((p) => ({ path: p, change: "added" as const }))]
    : [];
  const restorable = rows.filter((r) => r.change !== "added").map((r) => r.path);
  const toggle = (p: string) => setPicked((x) => (x.includes(p) ? x.filter((y) => y !== p) : [...x, p]));

  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{d.snapshot.label}</h2>
        <Badge tone={KIND_TONE[d.snapshot.kind]}>{KIND_LABEL[d.snapshot.kind]}</Badge>
        <span className="text-xs text-muted">{new Date(d.snapshot.created_at).toLocaleString()} · by {d.snapshot.created_by} · {d.files.length} files · {d.tasks.length} tasks · {d.memory_count} memories</span>
        <div className="flex-1" />
        <Button size="sm" onClick={() => setRestoring(true)}><RotateCcw size={13} /> Restore…</Button>
        <Button size="sm" variant="ghost" onClick={() => setExporting(true)}><Copy size={13} /> Copy to a new folder</Button>
        <Button size="sm" variant="ghost" onClick={async () => (await ask("Delete this snapshot? Its file copies are removed unless another snapshot uses them. This can't be undone.")) && act(() => rpc("snapshots.delete", { project_id: project!.id, id }), "Snapshot deleted").then((r) => r && onGone())}><Trash2 size={13} /></Button>
      </div>
      {d.skipped.length > 0 && <p className="rounded-md bg-yellow-500/10 px-3 py-2 text-xs text-yellow-300">Not copied: {d.skipped.slice(0, 5).map((x) => `${x.path} (${x.reason})`).join(", ")}{d.skipped.length > 5 ? ` and ${d.skipped.length - 5} more` : ""}</p>}

      <Card
        title="What changed"
        action={
          <div className="flex items-center gap-2 text-xs text-muted">
            <Button size="sm" variant="ghost" title="Compare again (picks up changes made since)" onClick={() => (cmp.reload(), diff.reload())}><RefreshCw size={12} /></Button>
            compared with
            <Select className="h-7 w-56" value={to} onChange={(e) => (setTo(e.target.value), setFile(null))}>
              <option value="current">the folder now</option>
              {all.filter((x) => x.id !== id).map((x) => <option key={x.id} value={x.id}>{x.label} ({fmtTime(x.created_at)})</option>)}
            </Select>
          </div>
        }
      >
        {!c ? <p className="text-xs text-muted">Comparing…</p> : rows.length === 0 ? <p className="text-xs text-muted">No file differences ({c.unchanged} files identical).</p> : (
          <>
            <p className="mb-2 text-xs text-muted">{c.modified.length} changed · {c.added.length} new since · {c.removed.length} deleted since · {c.unchanged} identical</p>
            <div className="max-h-72 overflow-auto rounded-md border border-line">
              {rows.map((r) => (
                <div key={r.path} className={cn("flex items-center gap-2 border-b border-line/50 px-2 py-1 text-xs hover:bg-hover/40", file === r.path && "bg-hover")}>
                  {to === "current" && r.change !== "added" ? <input type="checkbox" checked={picked.includes(r.path)} onChange={() => toggle(r.path)} title="Pick for restore" /> : <span className="w-[13px]" />}
                  <Badge tone={r.change === "modified" ? "yellow" : r.change === "added" ? "green" : "red"}>{r.change === "modified" ? "changed" : r.change === "added" ? "new" : "deleted"}</Badge>
                  <button className="flex-1 truncate text-left font-mono" onClick={() => setFile(r.path)}>{r.path}</button>
                </div>
              ))}
            </div>
          </>
        )}
      </Card>

      {file && (
        <Card title={<span className="font-mono text-xs">{file}</span>} action={diff.data && !diff.data.binary && <span className="text-xs"><span className="text-emerald-400">+{diff.data.added}</span> <span className="text-red-400">−{diff.data.removed}</span></span>}>
          {!diff.data ? <p className="text-xs text-muted">Loading…</p> : diff.data.binary ? <p className="text-xs text-muted">Binary file: no line diff. You can still restore it.</p> : <DiffView lines={diff.data.lines} />}
          <p className="mt-2 text-[11px] text-muted">Red = in the snapshot, green = {to === "current" ? "in the folder now" : "in the other snapshot"}.</p>
        </Card>
      )}

      <Card title="Task state in this snapshot">
        <div className="max-h-48 space-y-1 overflow-auto text-xs">
          {d.tasks.length === 0 && <p className="text-muted">No tasks.</p>}
          {d.tasks.map((t) => <div key={t.id} className="flex gap-2"><Badge>{label(t.status)}</Badge><span className="flex-1 truncate">{t.title}</span><span className="text-muted">{t.assigned_agent ?? ""}</span></div>)}
        </div>
      </Card>

      <RestoreModal open={restoring} onClose={() => setRestoring(false)} id={id} picked={picked} restorable={restorable} />
      <ExportModal open={exporting} onClose={() => setExporting(false)} id={id} snap={d.snapshot} />
    </div>
  );
}

function RestoreModal({ open, onClose, id, picked, restorable }: { open: boolean; onClose: () => void; id: string; picked: string[]; restorable: string[] }) {
  const { project } = useApp();
  const act = useAction();
  const [o, setO] = useState({ which: "picked" as "picked" | "all" | "none", tasks: false, memories: false, remove_new: false });
  // Every time the dialog opens it starts from nothing: earlier choices (like deleting new files) don't carry over.
  useEffect(() => setO({ which: picked.length ? "picked" : restorable.length ? "all" : "none", tasks: false, memories: false, remove_new: false }), [open]);
  // Counted by the restore's own rules against the folder now, whatever the page is comparing with.
  const del = useRpc<{ remove: string[]; keep: { path: string; reason: string }[] }>(open ? "snapshots.delete_preview" : null, { project_id: project!.id, id }, ["snapshots", "locks"]);
  const count = del.loading || del.error ? undefined : del.data;
  // Files change on disk without telling Brimtail: count again when you come back to the window.
  useEffect(() => {
    if (!open) return;
    const again = () => (del.setData(undefined), del.reload());
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [open, del.reload]);
  const go = () =>
    act(
      () =>
        rpc<{ safety_snapshot: string; restored: string[]; removed: string[]; skipped: { path: string; reason: string }[]; tasks_restored: number; memories_restored: number }>("snapshots.restore", {
          project_id: project!.id,
          id,
          files: o.which === "all" ? "all" : o.which === "picked" ? picked : [],
          tasks: o.tasks,
          memories: o.memories,
          remove_new: o.remove_new,
        }),
    ).then((r) => {
      if (!r) return;
      note(
        `Restored ${r.restored.length} file(s)${r.removed.length ? `, removed ${r.removed.length} newer file(s)` : ""}, ${r.tasks_restored} task(s), ${r.memories_restored} memor${r.memories_restored === 1 ? "y" : "ies"}.` +
          (r.skipped.length ? `\n\nSkipped: ${r.skipped.map((x) => `${x.path} (${x.reason})`).join(", ")}` : "") +
          `\n\nYour previous state was saved as a "Before restore" snapshot, so you can undo this.`,
      );
      onClose();
    });
  // Nothing is deleted before you've seen how many.
  const uncounted = o.remove_new && !count;
  const nothing = o.which === "none" && !o.tasks && !o.memories && !o.remove_new;
  return (
    <Modal open={open} onClose={onClose} title="Restore from this snapshot" footer={<Button variant="primary" disabled={nothing || uncounted} onClick={go}><RotateCcw size={13} /> Restore</Button>}>
      <div className="space-y-3 text-sm">
        <p className="text-xs text-muted">Before anything changes, Brimtail saves a "Before restore" snapshot of the current files, tasks and memories, so newer work isn't lost. Files an agent has locked, and files that can't be saved first (larger than 50 MB, or in use), are left as they are.</p>
        <Field label="Files">
          <Select value={o.which} onChange={(e) => { const which = e.target.value as any; setO((x) => ({ ...x, which })); }}>
            <option value="picked" disabled={!picked.length}>The {picked.length} file(s) I ticked</option>
            <option value="all">Every changed or deleted file ({restorable.length})</option>
            <option value="none">No files</option>
          </Select>
        </Field>
        <Toggle checked={o.remove_new} onChange={(v) => setO((x) => ({ ...x, remove_new: v }))} label={count ? `Also delete the ${count.remove.length} file(s) that aren't in this snapshot` : del.error ? "Also delete the files that aren't in this snapshot (couldn't count them, so they can't be deleted now)" : "Also delete the files that aren't in this snapshot (counting…)"} />
        {o.remove_new && !!count?.keep.length && <p className="text-xs text-muted">Kept: {count.keep.slice(0, 5).map((x) => `${x.path} (${x.reason})`).join(", ")}{count.keep.length > 5 ? ` and ${count.keep.length - 5} more` : ""}</p>}
        <Toggle checked={o.tasks} onChange={(v) => setO((x) => ({ ...x, tasks: v }))} label="Put tasks back to their status, assignee and progress at that time (tasks created since are left alone)" />
        <Toggle checked={o.memories} onChange={(v) => setO((x) => ({ ...x, memories: v }))} label="Put memories back to their text at that time (as a new revision; newer memories are left alone)" />
      </div>
    </Modal>
  );
}

function ExportModal({ open, onClose, id, snap }: { open: boolean; onClose: () => void; id: string; snap: Snapshot }) {
  const { project } = useApp();
  const act = useAction();
  const [name, setName] = useState("");
  useEffect(() => setName(`${(project?.root_path ?? "project").split(/[\\/]/).pop()}-${snap.created_at.slice(0, 10)}`), [open]);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Copy this snapshot to a new folder"
      footer={<Button variant="primary" disabled={!name.trim()} onClick={() => act(() => rpc<{ path: string; files: number }>("snapshots.export", { project_id: project!.id, id, folder: name })).then((r) => r && (note(`Copied ${r.files} files to ${r.path}`), onClose()))}>Copy</Button>}
    >
      <p className="mb-3 text-xs text-muted">Creates a separate folder next to the project with the files as they were, so you can try another direction without touching the project. Nothing is overwritten: the folder must not exist yet.</p>
      <Field label="Folder name"><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
    </Modal>
  );
}
