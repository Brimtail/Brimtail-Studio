// Memory Vault extras: smart lists (saved filters) and the optional Markdown folder copy.
import { useState } from "react";
import { FolderSync, ListFilter, Trash2 } from "lucide-react";
import { MEMORY_CATEGORIES, VERIFICATION } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Button, Field, Input, Modal, Select, Toggle, ask } from "./ui";

export interface SmartList { id: string; name: string; query: Record<string, any>; preset: boolean; created_by: string }

/** Pick a smart list; the vault then shows exactly what it matches. */
export function SmartListPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { project } = useApp();
  const act = useAction();
  const lists = useRpc<SmartList[]>(project ? "queries.list" : null, { project_id: project?.id }, ["memories"]);
  const [editing, setEditing] = useState(false);
  const cur = lists.data?.find((l) => l.id === value);
  return (
    <div className="flex items-center gap-1">
      <Select className="w-56" value={value} onChange={(e) => onChange(e.target.value)} title="Smart lists: saved filters">
        <option value="">No smart list</option>
        <optgroup label="Yours">
          {(lists.data ?? []).filter((l) => !l.preset).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </optgroup>
        <optgroup label="Ready-made">
          {(lists.data ?? []).filter((l) => l.preset).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </optgroup>
      </Select>
      <Button size="icon" variant="ghost" title="New smart list" onClick={() => setEditing(true)}><ListFilter size={14} /></Button>
      {cur && !cur.preset && (
        <Button size="icon" variant="ghost" title={`Delete "${cur.name}"`} onClick={async () => (await ask(`Delete the smart list "${cur.name}"? The memories stay.`)) && act(() => rpc("queries.delete", { project_id: project!.id, id: cur.id }), "Smart list deleted").then(() => onChange(""))}>
          <Trash2 size={13} />
        </Button>
      )}
      <NewSmartList open={editing} onClose={() => setEditing(false)} onSaved={(id) => { setEditing(false); onChange(id); }} />
    </div>
  );
}

function NewSmartList({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: (id: string) => void }) {
  const { project } = useApp();
  const act = useAction();
  const blank = { name: "", text: "", category: "", verification: "", agent: "", since_days: "", path: "", key: "", op: "=", value: "", pinned: false };
  const [f, setF] = useState(blank);
  const query = () => ({
    text: f.text || undefined,
    category: f.category || undefined,
    verification: f.verification || undefined,
    agent: f.agent || undefined,
    since_days: f.since_days ? Number(f.since_days) : undefined,
    path: f.path || undefined,
    property: f.key ? { key: f.key, op: f.op, value: f.value } : undefined,
    pinned: f.pinned || undefined,
  });
  const preview = useRpc<unknown[]>(open && project ? "queries.run" : null, { project_id: project?.id, query: query() });
  return (
    <Modal open={open} onClose={onClose} title="New smart list">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><Input autoFocus placeholder="Unverified decisions from Codex this week" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Words it must contain"><Input value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} /></Field>
        <Field label="Category">
          <Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
            <option value="">Any</option>
            {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}
          </Select>
        </Field>
        <Field label="Verification">
          <Select value={f.verification} onChange={(e) => setF({ ...f, verification: e.target.value })}>
            <option value="">Any</option>
            {VERIFICATION.map((v) => <option key={v} value={v}>{label(v)}</option>)}
          </Select>
        </Field>
        <Field label="Saved by">
          <Select value={f.agent} onChange={(e) => setF({ ...f, agent: e.target.value })}>
            <option value="">Anyone</option>
            <option value="codex">Codex</option>
            <option value="claude">Claude</option>
            <option value="user">You</option>
            <option value="system">Brimtail</option>
          </Select>
        </Field>
        <Field label="Changed in the last … days"><Input type="number" min={1} value={f.since_days} onChange={(e) => setF({ ...f, since_days: e.target.value })} /></Field>
        <Field label="Group (and what's inside)"><Input placeholder="Game/Weapons" value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} /></Field>
        <Field label="Property">
          <div className="flex gap-1">
            <Input placeholder="name" value={f.key} onChange={(e) => setF({ ...f, key: e.target.value })} />
            <Select className="w-16" value={f.op} onChange={(e) => setF({ ...f, op: e.target.value })}><option value="=">=</option><option value=">=">≥</option></Select>
            <Input placeholder="value" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} />
          </div>
        </Field>
      </div>
      <label className="mt-3 flex items-center gap-2 text-xs"><Toggle checked={f.pinned} onChange={(v) => setF({ ...f, pinned: v })} /> Pinned only</label>
      <div className="mt-4 flex items-center justify-end gap-2">
        <span className="mr-auto text-xs text-muted">{preview.error ? String(preview.error) : `${preview.data?.length ?? 0} match now`}</span>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!f.name.trim()}
          onClick={async () => {
            const r = await act(() => rpc<{ id: string }>("queries.save", { project_id: project!.id, name: f.name, query: query() }), "Smart list saved");
            if (r) {
              setF(blank);
              onSaved(r.id);
            }
          }}
        >
          Save
        </Button>
      </div>
    </Modal>
  );
}

/** Optional: keep a copy of the vault as Markdown files in a folder (opens in Obsidian). */
export function FolderCopyButton() {
  const { project } = useApp();
  const act = useAction();
  const [open, setOpen] = useState(false);
  const st = useRpc<{ dir: string; enabled: boolean; last_sync: string | null; last_error: string | null; files: number }>(project ? "vault_sync.get" : null, { project_id: project?.id }, ["memories"]);
  const [dir, setDir] = useState<string | null>(null);
  const d = st.data;
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)} title="Keep a copy of this vault as Markdown files in a folder">
        <FolderSync size={13} /> Folder copy{d?.enabled ? " (on)" : ""}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Markdown folder copy">
        <p className="mb-3 text-xs text-muted">
          Brimtail writes every memory of this project as a Markdown file into a folder you choose (groups become sub-folders, [[links]] stay links), so you can open it in Obsidian or any editor.
          It's one way: edits in the folder don't come back. Locked notes are written without their text. Brimtail only ever removes files it wrote itself. Off by default.
        </p>
        <Field label="Folder (must already exist)">
          <Input placeholder="C:\Users\you\Documents\BrimtailVault" value={dir ?? d?.dir ?? ""} onChange={(e) => setDir(e.target.value)} />
        </Field>
        <div className="mt-2 text-xs text-muted">
          {d?.enabled ? `On: ${d.files} file(s), last written ${d.last_sync ? fmtTime(d.last_sync) : "never"}.` : "Off."}
          {d?.last_error && <span className="text-red-400"> Last problem: {d.last_error}</span>}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          {d?.enabled && <Button variant="ghost" onClick={() => act(() => rpc("vault_sync.set", { project_id: project!.id, dir: d.dir, enabled: false }), "Folder copy turned off").then(st.reload)}>Turn off</Button>}
          {d?.enabled && <Button variant="ghost" onClick={() => act(() => rpc<{ written: number; removed: number }>("vault_sync.run", { project_id: project!.id }), "Folder updated").then(st.reload)}>Write now</Button>}
          <Button variant="primary" onClick={() => act(() => rpc("vault_sync.set", { project_id: project!.id, dir: dir ?? d?.dir ?? "", enabled: true }), "Folder copy is on").then(st.reload)}>
            {d?.enabled ? "Save folder" : "Turn on"}
          </Button>
        </div>
      </Modal>
    </>
  );
}
