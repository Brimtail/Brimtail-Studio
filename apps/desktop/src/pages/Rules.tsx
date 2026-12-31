// Rules: everything the agents are told about how to work. Base is shared by every set; the other
// sets build on it for a kind of project. Each project uses one set (chosen when you create it, or
// in Projects). Changes reach the agents straight away.
import { useEffect, useState } from "react";
import { ClipboardPaste, Eye, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useRpc } from "../lib/hooks";
import { setupLines, setupText, type SetupItem } from "../components/Setup";
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, Select, Textarea, cn, ask } from "../components/ui";

export interface Section { key: string; title: string; body: string }
interface SetRow { id: string; name: string; description: string; parent_id: string | null; sections: Section[]; builtin: boolean; projects: number }
interface SetFull extends SetRow { resolved: (Section & { from: string })[]; setup: SetupItem[] }

const BASE = "rs_base";

/** "## Title" headings split pasted Markdown into sections (what Claude or Codex write for you). */
export function parsePasted(text: string): Section[] {
  const out: Section[] = [];
  let cur: Section | null = null;
  for (const line of text.split(/\r?\n/)) {
    const h = /^#{1,3}\s+(.+)$/.exec(line.trim());
    if (h) {
      if (cur) out.push(cur);
      cur = { key: "", title: h[1].trim(), body: "" };
    } else if (cur) cur.body += (cur.body ? "\n" : "") + line;
  }
  if (cur) out.push(cur);
  return out.map((x) => ({ ...x, body: x.body.trim() })).filter((x) => x.title && x.body);
}

export default function RulesPage() {
  const sets = useRpc<SetRow[]>("rules.list", {}, ["team"]);
  const [open, setOpen] = useState<string>(BASE);
  const [creating, setCreating] = useState(false);
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Rules"
        subtitle="How the agents work: Base is shared by every set (sessions, chat replies, memories, notes, Canvas, learning, teamwork); each other set adds the rules for one kind of project. Each project uses one set, and changes reach the agents straight away."
        actions={<Button size="sm" variant="primary" onClick={() => setCreating(true)}><Plus size={13} /> New rule set</Button>}
      />
      <div className="flex min-h-0 flex-1">
        <div className="w-64 shrink-0 overflow-auto border-r border-line">
          {(sets.data ?? []).map((r) => (
            <button key={r.id} onClick={() => setOpen(r.id)} className={cn("block w-full border-b border-line px-4 py-2.5 text-left", open === r.id ? "bg-hover" : "hover:bg-hover/50")}>
              <div className="flex items-center gap-1.5 text-sm font-medium">
                {r.name}
                {r.id === BASE && <Badge tone="purple">shared</Badge>}
              </div>
              <div className="text-[11px] text-muted">
                {r.id === BASE ? "In every set" : `Built on ${sets.data?.find((x) => x.id === r.parent_id)?.name ?? "Base"}`} · {r.projects} project(s)
              </div>
            </button>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-auto p-6">
          {open ? <Editor key={open} id={open} all={sets.data ?? []} onGone={() => setOpen(BASE)} /> : <Empty title="Pick a rule set" />}
        </div>
      </div>
      <NewSet open={creating} all={sets.data ?? []} onClose={() => setCreating(false)} onMade={(id) => { setCreating(false); setOpen(id); }} />
    </div>
  );
}

/** The rules of a set, one box per section (also on the New project screen). */
export function SectionList({ sections, onChange }: { sections: Section[]; onChange: (v: Section[]) => void }) {
  const edit = (i: number, patch: Partial<Section>) => onChange(sections.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  if (!sections.length) return <p className="text-xs text-muted">No sections of its own yet.</p>;
  return (
    <div className="space-y-3">
      {sections.map((sec, i) => (
        <div key={i} className="rounded-md border border-line p-3">
          <div className="mb-2 flex items-center gap-2">
            <Input aria-label="Section title" className="font-medium" value={sec.title} onChange={(e) => edit(i, { title: e.target.value })} />
            {sec.key === "teamwork" && <Badge tone="yellow">uses Team settings</Badge>}
            <Button size="icon" variant="ghost" title="Remove this section" onClick={() => onChange(sections.filter((_, j) => j !== i))}><X size={13} /></Button>
          </div>
          <Textarea aria-label={sec.title} className="min-h-28 font-mono text-xs" value={sec.body} onChange={(e) => edit(i, { body: e.target.value })} />
        </div>
      ))}
    </div>
  );
}

function Editor({ id, all, onGone }: { id: string; all: SetRow[]; onGone: () => void }) {
  const act = useAction();
  const set = useRpc<SetFull>("rules.get", { id }, ["team"]);
  const [f, setF] = useState<{ name: string; description: string; parent_id: string | null; sections: Section[] } | null>(null);
  const [preview, setPreview] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [paste, setPaste] = useState("");
  useEffect(() => {
    if (set.data && !f) setF({ name: set.data.name, description: set.data.description, parent_id: set.data.parent_id, sections: set.data.sections });
  }, [set.data, f]);
  if (!set.data || !f) return null;
  const isBase = id === BASE;
  const inherited = set.data.resolved.filter((x) => !set.data!.sections.some((o) => o.key === x.key));
  const dirty = JSON.stringify(f) !== JSON.stringify({ name: set.data.name, description: set.data.description, parent_id: set.data.parent_id, sections: set.data.sections });
  const save = () => act(() => rpc("rules.save", { id, ...f }), "Rules saved: the agents get them now").then((r) => r && set.reload().then(() => setF(null)));
  return (
    <div className="space-y-4">
      <Card
        title={set.data.name}
        action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setPreview(true)}><Eye size={13} /> What the agents get</Button>
            {set.data.builtin && <Button size="sm" variant="ghost" onClick={async () => (await ask(`Put "${set.data!.name}" back the way Brimtail wrote it? Your changes to this set are lost.`)) && act(() => rpc("rules.reset", { id }), "Back to the original").then(() => set.reload().then(() => setF(null)))}><RotateCcw size={13} /> Reset</Button>}
            {!isBase && <Button size="sm" variant="ghost" className="text-red-400" onClick={async () => (await ask(`Delete "${set.data!.name}"? Projects using it switch to the set it's built on.`)) && act(() => rpc("rules.delete", { id }), "Rule set deleted").then(onGone)}><Trash2 size={13} /></Button>}
            <Button size="sm" variant="primary" disabled={!dirty} onClick={save}>Save</Button>
          </div>
        }
      >
        <div className="grid grid-cols-3 gap-3">
          <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Built on">
            <Select value={f.parent_id ?? ""} disabled={isBase} onChange={(e) => setF({ ...f, parent_id: e.target.value })}>
              {isBase ? <option value="">Nothing (Base is the root)</option> : all.filter((x) => x.id !== id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
          </Field>
          <Field label="What it's for"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        </div>
        {isBase && <p className="mt-2 text-[11px] text-muted">Base is in every set. Some rules are also enforced by Brimtail itself (no approving your own work, one project per key, bridge blocks): changing their wording here doesn't switch those off. {"{{max_planning_rounds}}"}, {"{{max_review_rounds}}"} and {"{{approval_policy}}"} are filled in from each project's Team settings.</p>}
      </Card>

      {!isBase && inherited.length > 0 && (
        <Card title="Inherited (read only here)">
          <p className="mb-2 text-[11px] text-muted">These come from the sets this one is built on. Base sections are changed in Base; to change one from another set, add a section with the same title here.</p>
          <div className="flex flex-wrap gap-1">
            {inherited.map((x) => <Badge key={x.key} tone={x.from === "Base" ? "purple" : "blue"}>{x.title} · {x.from}</Badge>)}
          </div>
        </Card>
      )}

      <Card
        title={isBase ? "Sections (shared by every set)" : "This set's own sections"}
        action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setPasting(true)}><ClipboardPaste size={13} /> Paste rules</Button>
            <Button size="sm" variant="ghost" onClick={() => setF({ ...f, sections: [...f.sections, { key: "", title: "New section", body: "- " }] })}><Plus size={13} /> Add section</Button>
          </div>
        }
      >
        <SectionList sections={f.sections} onChange={(sections) => setF({ ...f, sections })} />
      </Card>

      <SetupEditor key={`${id}:${set.data.setup.map((x) => x.title + x.why).join()}`} id={id} items={set.data.setup} reload={set.reload} />

      <Modal open={preview} onClose={() => setPreview(false)} title={`What the agents get: ${set.data.name}`} wide>
        <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap text-xs">{set.data.resolved.map((x) => `## ${x.title}  (${x.from})\n${x.body}`).join("\n\n")}</pre>
      </Modal>
      <Modal open={pasting} onClose={() => setPasting(false)} title="Paste rules" wide>
        <p className="mb-2 text-xs text-muted">Paste rules written as Markdown, one "## Heading" per section (ask Claude or Codex to write them like that). They're added to this set; a section with the same title replaces the old one.</p>
        <Textarea className="min-h-64 font-mono text-xs" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"## Combat\n- Hitboxes are checked on the server\n\n## UI\n- ..."} />
        <div className="mt-3 flex justify-end gap-2">
          <span className="mr-auto self-center text-xs text-muted">{parsePasted(paste).length} section(s) found</span>
          <Button variant="ghost" onClick={() => setPasting(false)}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!parsePasted(paste).length}
            onClick={() => {
              const add = parsePasted(paste);
              const kept = f.sections.filter((x) => !add.some((a) => a.title.toLowerCase() === x.title.toLowerCase()));
              setF({ ...f, sections: [...kept, ...add.map((a) => ({ ...a, key: f.sections.find((x) => x.title.toLowerCase() === a.title.toLowerCase())?.key ?? "" }))] });
              setPaste("");
              setPasting(false);
            }}
          >
            Add to this set (then Save)
          </Button>
        </div>
      </Modal>
    </div>
  );
}

/** What this kind of project suggests to set up (shown when you make a project, and on its page). */
function SetupEditor({ id, items, reload }: { id: string; items: SetupItem[]; reload: () => unknown }) {
  const act = useAction();
  const [text, setText] = useState(setupText(items));
  return (
    <Card title="Setup list" action={<Button size="sm" variant="primary" disabled={text.trim() === setupText(items).trim()} onClick={() => act(() => rpc("rules.setup_save", { id, items: setupLines(text) }), "Setup list saved").then(reload)}>Save list</Button>}>
      <p className="mb-2 text-[11px] text-muted">What to set up for this kind of project, one step per line. After a colon and a space you can say why. Projects also get the lists of the sets this one is built on. This list is for you, not for the agents. A step whose name you keep still ticks itself off where Brimtail can see it's done.</p>
      <Textarea className="min-h-40 text-xs" value={text} onChange={(e) => setText(e.target.value)} placeholder="Put the recordings in the folder: the agents can only use what's there" />
    </Card>
  );
}

function NewSet({ open, all, onClose, onMade }: { open: boolean; all: SetRow[]; onClose: () => void; onMade: (id: string) => void }) {
  const act = useAction();
  const [f, setF] = useState({ name: "", description: "", parent_id: BASE, paste: "" });
  useEffect(() => {
    if (open) setF({ name: "", description: "", parent_id: BASE, paste: "" });
  }, [open]);
  const sections = parsePasted(f.paste);
  return (
    <Modal open={open} onClose={onClose} title="New rule set" wide>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><Input autoFocus placeholder="Roblox obby" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Built on">
          <Select value={f.parent_id} onChange={(e) => setF({ ...f, parent_id: e.target.value })}>
            {all.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </Field>
      </div>
      <Field label="What it's for"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      <Field label='Its rules (optional): paste Markdown with one "## Heading" per section'>
        <Textarea className="min-h-48 font-mono text-xs" value={f.paste} onChange={(e) => setF({ ...f, paste: e.target.value })} />
      </Field>
      <div className="mt-3 flex justify-end gap-2">
        <span className="mr-auto self-center text-xs text-muted">{sections.length} section(s) · Base's sections are always included</span>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!f.name.trim()} onClick={async () => {
          const r = await act(() => rpc<{ id: string }>("rules.save", { name: f.name, description: f.description, parent_id: f.parent_id, sections }), "Rule set made");
          if (r) onMade(r.id);
        }}>Create</Button>
      </div>
    </Modal>
  );
}
