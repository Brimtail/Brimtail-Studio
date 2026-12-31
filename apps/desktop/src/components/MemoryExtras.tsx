// Memory Vault extras: attachments, properties, nested groups (path), the chat a memory came from,
// and locked notes.
import { useRef, useState } from "react";
import { FolderTree, Lock, MessagesSquare, Paperclip, Plus, Unlock, X } from "lucide-react";
import type { Conversation, Memory } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Input, Modal } from "./ui";

const readBase64 = (f: File) =>
  new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });

/** "Game/Weapons/Sword" as clickable crumbs (click one to show that group). */
export function PathCrumbs({ path, onPick }: { path?: string; onPick?: (p: string) => void }) {
  if (!path) return null;
  const parts = path.split("/");
  return (
    <span className="inline-flex flex-wrap items-center gap-0.5 text-[11px] text-muted">
      <FolderTree size={11} />
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && " / "}
          <button className="hover:text-fg hover:underline" onClick={() => onPick?.(parts.slice(0, i + 1).join("/"))}>{p}</button>
        </span>
      ))}
    </span>
  );
}

/** Group filter for the vault list: every group used in this project. */
export function GroupFilter({ value, onChange }: { value: string; onChange: (p: string) => void }) {
  const { project } = useApp();
  const groups = useRpc<{ path: string; n: number }[]>(project ? "memories.groups" : null, { project_id: project?.id }, ["memories"]);
  // Parents count too: "Game" includes "Game/Weapons".
  const all = new Map<string, number>();
  for (const g of groups.data ?? []) {
    const parts = g.path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      all.set(p, (all.get(p) ?? 0) + g.n);
    }
  }
  if (!all.size) return null;
  return (
    <select className="h-9 rounded-md border border-line bg-panel px-2 text-xs" value={value} onChange={(e) => onChange(e.target.value)} title="Show one group and everything inside it">
      <option value="">All groups</option>
      {[...all.entries()].sort().map(([p, n]) => (
        <option key={p} value={p}>{"  ".repeat(p.split("/").length - 1)}{p.split("/").pop()} ({n})</option>
      ))}
    </select>
  );
}

/** Where it came from: the chat, as a link. */
export function SourceChat({ id }: { id?: string | null }) {
  const { project, go } = useApp();
  const convs = useRpc<Conversation[]>(project && id ? "conversations.list" : null, { project_id: project?.id }, []);
  if (!id) return null;
  const c = convs.data?.find((x) => x.id === id);
  return (
    <button className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline" onClick={() => go("chat", id)} title="Open the chat this memory came from">
      <MessagesSquare size={11} /> from chat {c ? `"${c.title}"` : ""}
    </button>
  );
}

/** Labelled fields. Read view, or an editor (name: value rows). */
export function Properties({ value, editing, onChange }: { value: Record<string, string>; editing: boolean; onChange: (v: Record<string, string>) => void }) {
  const rows = Object.entries(value);
  if (!editing)
    return rows.length ? (
      <div className="flex flex-wrap gap-1">
        {rows.map(([k, v]) => (
          <span key={k} className="rounded border border-line px-1.5 py-0.5 text-[11px]"><span className="text-muted">{k}:</span> {v || "—"}</span>
        ))}
      </div>
    ) : null;
  const set = (i: number, k: string, v: string) => {
    const next = rows.slice();
    next[i] = [k, v];
    onChange(Object.fromEntries(next));
  };
  return (
    <div className="space-y-1">
      {rows.map(([k, v], i) => (
        <div key={i} className="flex gap-1.5">
          <Input className="h-7 w-40 text-xs" value={k} placeholder="name" onChange={(e) => set(i, e.target.value, v)} />
          <Input className="h-7 flex-1 text-xs" value={v} placeholder="value" onChange={(e) => set(i, k, e.target.value)} />
          <Button size="icon" variant="ghost" title="Remove" onClick={() => onChange(Object.fromEntries(rows.filter((_, j) => j !== i)))}><X size={12} /></Button>
        </div>
      ))}
      <Button size="sm" variant="ghost" onClick={() => onChange({ ...value, [`field ${rows.length + 1}`]: "" })}><Plus size={12} /> Add a property</Button>
    </div>
  );
}

function Thumb({ id, onRemove }: { id: string; onRemove?: () => void }) {
  const { project, go } = useApp();
  const a = useRpc<{ title: string; versions?: { mime: string }[] }>("artifacts.get", { project_id: project!.id, id });
  const mime = a.data?.versions?.[0]?.mime ?? "";
  const isImg = mime.startsWith("image/") && mime !== "image/svg+xml";
  const c = useRpc<{ data_url: string | null }>(isImg ? "artifacts.content" : null, { project_id: project!.id, id });
  if (a.error) return <span className="rounded border border-line px-2 py-1 text-[11px] text-muted">Removed file</span>;
  if (!a.data) return null;
  return (
    <span className="group relative inline-block">
      <button onClick={() => go("artifacts", id)} title={`${a.data.title}: open in Artifacts`}>
        {isImg && c.data?.data_url ? (
          <img src={c.data.data_url} alt={a.data.title} className="h-24 max-w-48 rounded-md border border-line object-cover" />
        ) : (
          <span className="inline-flex items-center gap-1 rounded border border-line px-2 py-1 text-[11px]"><Paperclip size={11} /> {a.data.title}</span>
        )}
      </button>
      {onRemove && (
        <button className="absolute -right-1.5 -top-1.5 hidden rounded-full bg-panel p-0.5 text-muted ring-1 ring-line hover:text-red-400 group-hover:block" title="Remove from this memory" onClick={onRemove}><X size={11} /></button>
      )}
    </span>
  );
}

/** Files and images attached to a memory; add more (stored like any shared file, every version kept). */
export function Attachments({ m }: { m: Memory }) {
  const { project, toast } = useApp();
  const act = useAction();
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const ids = m.attachments ?? [];
  const save = (next: string[]) => act(() => rpc("memories.update", { project_id: project!.id, id: m.id, patch: { attachments: next } }));
  const add = async (files: FileList) => {
    setBusy(true);
    const added: string[] = [];
    for (const f of Array.from(files)) {
      if (f.size > 10 * 1024 * 1024) {
        toast(`${f.name} is over 10 MB`, "error");
        continue;
      }
      const r = await act(async () => rpc<{ id: string }>("messages.attach", { project_id: project!.id, filename: f.name, data_base64: await readBase64(f) }));
      if (r) added.push(r.id);
    }
    setBusy(false);
    if (added.length) await save([...ids, ...added]);
  };
  return (
    <section>
      <div className="mb-1.5 flex items-center justify-between">
        <h4 className="text-xs font-semibold text-muted">Attachments</h4>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => picker.current?.click()}><Paperclip size={12} /> {busy ? "Adding…" : "Attach"}</Button>
        <input ref={picker} type="file" multiple className="hidden" onChange={(e) => { if (e.target.files?.length) void add(e.target.files); e.target.value = ""; }} />
      </div>
      {ids.length === 0 ? <p className="text-xs text-muted">None. Attach screenshots, concept art, Blender files, logs…</p> : (
        <div className="flex flex-wrap gap-2">{ids.map((id) => <Thumb key={id} id={id} onRemove={() => save(ids.filter((x) => x !== id))} />)}</div>
      )}
    </section>
  );
}

/** Lock with a password; open (read) or unlock for good. The password is never stored. */
export function LockControls({ m }: { m: Memory }) {
  const { project } = useApp();
  const act = useAction();
  const [mode, setMode] = useState<null | "lock" | "open" | "unlock">(null);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [shown, setShown] = useState<string | null>(null);
  const p = { project_id: project!.id, id: m.id };
  const close = () => {
    setMode(null);
    setPw("");
    setPw2("");
  };
  const go = async () => {
    if (mode === "lock") (await act(() => rpc("memories.lock", { ...p, password: pw }), "Locked")) && close();
    if (mode === "unlock") (await act(() => rpc("memories.unlock", { ...p, password: pw }), "Unlocked")) && close();
    if (mode === "open") {
      const r = await act(() => rpc<{ content: string }>("memories.read_locked", { ...p, password: pw }));
      if (r) {
        setShown(r.content);
        close();
      }
    }
  };
  return (
    <>
      {m.locked ? (
        <>
          <Button size="icon" variant="ghost" title="Open (stays locked)" onClick={() => setMode("open")}><Lock size={14} className="text-yellow-400" /></Button>
          <Button size="icon" variant="ghost" title="Unlock for good" onClick={() => setMode("unlock")}><Unlock size={14} /></Button>
        </>
      ) : (
        <Button size="icon" variant="ghost" title="Lock with a password (agents won't see the text)" onClick={() => setMode("lock")}><Lock size={14} /></Button>
      )}
      <Modal
        open={!!mode}
        onClose={close}
        title={mode === "lock" ? "Lock this note" : mode === "open" ? "Open locked note" : "Unlock for good"}
        footer={
          <>
            <Button variant="ghost" onClick={close}>Cancel</Button>
            <Button variant="primary" disabled={pw.length < 4 || (mode === "lock" && pw !== pw2)} onClick={go}>{mode === "lock" ? "Lock" : mode === "open" ? "Open" : "Unlock"}</Button>
          </>
        }
      >
        {mode === "lock" && (
          <p className="text-xs text-muted">
            The text is encrypted with this password. Agents and search will only see the title. Earlier versions of the text are wiped. <b>If you forget the password, the text can't be recovered.</b>
          </p>
        )}
        <Input type="password" autoFocus placeholder="Password (at least 4 characters)" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === "Enter" && mode !== "lock" && pw.length >= 4 && go()} />
        {mode === "lock" && <Input type="password" className="mt-2" placeholder="Type it again" value={pw2} onChange={(e) => setPw2(e.target.value)} />}
      </Modal>
      <Modal open={shown !== null} onClose={() => setShown(null)} title={m.title} wide>
        <div className="prose-pre whitespace-pre-wrap rounded-md border border-line bg-panel p-3.5 text-[13px]">{shown}</div>
        <p className="mt-2 text-[11px] text-muted"><Badge tone="yellow">Still locked</Badge> Closing this hides the text again.</p>
      </Modal>
    </>
  );
}
