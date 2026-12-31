// Playbooks: templates the agents write for themselves after finishing an objective, so next time they
// start from what worked (steps, who did what best, tools, lessons). Publish one to the library to let
// every project's agents use it.
import { useEffect, useState } from "react";
import { BookOpen, Check, Library, Pencil, Plus, Trash2, Upload, X } from "lucide-react";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Field, Input, Modal, NoProject, PageHeader, Tabs, Textarea, agentTone, cn, ask } from "../components/ui";

interface Playbook {
  id: string;
  project_id: string | null;
  scope: "project" | "library";
  title: string;
  applies_to: string;
  summary: string;
  steps: string[];
  roles: { codex?: string; claude?: string };
  tools: string[];
  lessons: string[];
  created_by: string;
  version: number;
  uses: number;
  source_project_name: string | null;
  updated_at: string;
}

interface Offer { id: string; project_name: string; offered_by: string; why: string; created_at: string; playbook: Playbook; replaces: boolean }

export default function PlaybooksPage() {
  const { project } = useApp();
  const list = useRpc<Playbook[]>(project ? "playbooks.list" : null, { project_id: project?.id }, ["team"]);
  const [tab, setTab] = useState<"project" | "library" | "waiting">("project");
  const offers = useRpc<Offer[]>("playbooks.offers", {}, ["team", "projects"]);
  const waiting = offers.data ?? [];
  const [sel, setSel] = useState<string | null>(null);
  const [edit, setEdit] = useState<Playbook | "new" | null>(null);
  useEffect(() => setSel(null), [project?.id, tab]);
  if (!project) return <NoProject />;
  const items = tab === "waiting" ? waiting.map((o) => o.playbook) : (list.data ?? []).filter((p) => p.scope === tab);
  const offer = tab === "waiting" ? waiting.find((o) => o.playbook.id === sel) ?? null : null;
  const current = tab === "waiting" ? offer?.playbook ?? null : (list.data ?? []).find((p) => p.id === sel) ?? null;

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Playbooks"
        subtitle="Templates the agents write after finishing an objective: the steps that worked, who did what best, the tools they used and the lessons learned. Next time they get a similar job, they start from it. Agents can suggest a good one for all your projects: it waits for your yes or no."
        actions={<Button variant="primary" onClick={() => setEdit("new")}><Plus size={14} /> New playbook</Button>}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex w-[340px] shrink-0 flex-col border-r border-line">
          <div className="border-b border-line p-2">
            <Tabs value={tab} onChange={setTab} items={[{ value: "project", label: "This project" }, { value: "library", label: "All projects" }, { value: "waiting", label: <span className="flex items-center gap-1.5">Waiting {waiting.length > 0 && <Badge tone="purple">{waiting.length}</Badge>}</span> }]} />
          </div>
          <div className="flex-1 overflow-auto">
            {tab === "waiting" && !items.length && <p className="p-4 text-xs text-muted">Nothing waiting. When an agent thinks a playbook would help all your projects, it shows up here.</p>}
            {tab !== "waiting" && items.length === 0 && (
              <p className="p-4 text-xs text-muted">
                {tab === "project" ? "None yet. Agents save one when they finish an objective (playbook_save)." : "Nothing published yet. Open a project playbook and choose Share with all projects."}
              </p>
            )}
            {items.map((p) => (
              <button key={p.id} onClick={() => setSel(p.id)} className={cn("w-full border-b border-line/60 px-3 py-2.5 text-left hover:bg-hover/50", sel === p.id && "bg-hover")}>
                <div className="truncate text-[13px] font-medium">{p.title}</div>
                {p.applies_to && <div className="truncate text-[11px] text-muted">{p.applies_to}</div>}
                <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted">
                  <Badge tone={agentTone(p.created_by)}>{p.created_by}</Badge>
                  <span>v{p.version}</span>
                  <span>used {p.uses}×</span>
                  <span>{fmtTime(p.updated_at)}</span>
                </div>
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0 flex-1 overflow-auto">
          {current ? <Detail key={current.id} p={current} offer={offer} onEdit={() => setEdit(current)} onGone={() => setSel(null)} /> : <Empty icon={<BookOpen size={22} />} title="Pick a playbook">See its steps, roles, tools and lessons.</Empty>}
        </div>
      </div>
      {edit && <EditModal p={edit === "new" ? null : edit} onClose={() => setEdit(null)} onSaved={(id) => (setSel(id), setTab("project"), setEdit(null))} />}
    </div>
  );
}

function Detail({ p, offer, onEdit, onGone }: { p: Playbook; offer: Offer | null; onEdit: () => void; onGone: () => void }) {
  const { project } = useApp();
  const act = useAction();
  return (
    <div className="space-y-4 p-5">
      {offer && (
        <div className="rounded-lg border border-accent/40 bg-accent/10 p-3 text-[13px]">
          <b>{offer.offered_by === "codex" ? "Codex" : "Claude"} suggests this for all your projects</b>
          <p className="mt-1">{offer.why}</p>
          <p className="mt-1 text-[11px] text-muted">From {offer.project_name} · {fmtTime(offer.created_at)}. If you say yes, the agents of every project can read it.{offer.replaces ? " It replaces the one with the same title that's there now." : ""}</p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" variant="primary" onClick={() => act(() => rpc("playbooks.decide", { id: offer.id, approve: true, version: p.version }), "Added: every project's agents can use it").then((r) => r && onGone())}><Check size={13} /> Yes, add it</Button>
            <Button size="sm" onClick={() => act(() => rpc("playbooks.decide", { id: offer.id, approve: false, version: p.version }), "It stays in its own project").then((r) => r && onGone())}><X size={13} /> No</Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{p.title}</h2>
        <Badge tone={p.scope === "library" ? "purple" : "gray"}>{p.scope === "library" ? "Library" : "This project"}</Badge>
        <span className="text-xs text-muted">v{p.version} · by {p.created_by} · used {p.uses}× · {fmtTime(p.updated_at)}{p.source_project_name ? ` · from "${p.source_project_name}"` : ""}</span>
        <div className="flex-1" />
        {!offer && p.scope === "project" && <Button size="sm" onClick={onEdit}><Pencil size={13} /> Edit</Button>}
        {!offer && p.scope === "project" && (
          <Button size="sm" onClick={() => act(() => rpc("playbooks.publish", { project_id: project!.id, id: p.id }), "Published: every project's agents can now use it")}>
            <Upload size={13} /> Share with all projects
          </Button>
        )}
        {!offer && <Button size="sm" variant="ghost" onClick={async () => (await ask(`Delete the playbook "${p.title}"${p.scope === "library" ? " from the library (every project)" : ""}? This can't be undone.`)) && act(() => rpc("playbooks.delete", { project_id: project!.id, id: p.id }), "Deleted").then((r) => r && onGone())}>
          <Trash2 size={13} />
        </Button>}
      </div>
      {p.applies_to && <p className="text-sm"><b>Use it for:</b> {p.applies_to}</p>}
      {p.summary && <p className="whitespace-pre-wrap text-sm text-fg/90">{p.summary}</p>}
      {p.steps.length > 0 && (
        <Card title="Steps">
          <ol className="list-decimal space-y-1 pl-5 text-[13px]">{p.steps.map((x, i) => <li key={i}>{x}</li>)}</ol>
        </Card>
      )}
      {(p.roles.codex || p.roles.claude) && (
        <Card title="Who did what best">
          <div className="space-y-2 text-[13px]">
            {(["codex", "claude"] as const).map((a) => p.roles[a] && <div key={a} className="flex gap-2"><Badge tone={agentTone(a)}>{a === "codex" ? "Codex" : "Claude"}</Badge><span>{p.roles[a]}</span></div>)}
          </div>
        </Card>
      )}
      <div className="grid grid-cols-2 gap-4">
        {p.tools.length > 0 && <Card title="Tools that worked"><div className="flex flex-wrap gap-1">{p.tools.map((t) => <span key={t} className="rounded border border-line px-1.5 py-0.5 text-xs">{t}</span>)}</div></Card>}
        {p.lessons.length > 0 && <Card title="Lessons"><ul className="list-disc space-y-1 pl-5 text-[13px]">{p.lessons.map((x, i) => <li key={i}>{x}</li>)}</ul></Card>}
      </div>
      {p.scope === "library" && <p className="flex items-center gap-1.5 text-[11px] text-muted"><Library size={12} /> Library playbooks are read-only for agents. They save improved copies in their project, which you can publish again (it replaces this one).</p>}
    </div>
  );
}

const lines = (t: string) => t.split(/\r?\n/).map((x) => x.replace(/^\s*(\d+[.)]|[-*•])\s*/, "").trim()).filter(Boolean);

function EditModal({ p, onClose, onSaved }: { p: Playbook | null; onClose: () => void; onSaved: (id: string) => void }) {
  const { project } = useApp();
  const act = useAction();
  const [f, setF] = useState({
    title: p?.title ?? "",
    applies_to: p?.applies_to ?? "",
    summary: p?.summary ?? "",
    steps: (p?.steps ?? []).join("\n"),
    codex: p?.roles.codex ?? "",
    claude: p?.roles.claude ?? "",
    tools: (p?.tools ?? []).join("\n"),
    lessons: (p?.lessons ?? []).join("\n"),
  });
  const save = () =>
    act(() =>
      rpc<Playbook>("playbooks.save", {
        project_id: project!.id,
        input: {
          playbook_id: p?.id,
          title: f.title,
          applies_to: f.applies_to,
          summary: f.summary,
          steps: lines(f.steps),
          roles: { codex: f.codex || undefined, claude: f.claude || undefined },
          tools: lines(f.tools),
          lessons: lines(f.lessons),
        },
      }),
    "Saved").then((r) => r && onSaved(r.id));
  return (
    <Modal open onClose={onClose} title={p ? "Edit playbook" : "New playbook"} wide footer={<Button variant="primary" disabled={!f.title.trim()} onClick={save}>Save</Button>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Title"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="e.g. Python command-line tool" /></Field>
        <Field label="Use it for"><Input value={f.applies_to} onChange={(e) => setF({ ...f, applies_to: e.target.value })} placeholder="When the user asks for…" /></Field>
        <div className="col-span-2"><Field label="Summary"><Textarea value={f.summary} onChange={(e) => setF({ ...f, summary: e.target.value })} /></Field></div>
        <div className="col-span-2"><Field label="Steps" hint="One per line"><Textarea className="min-h-28" value={f.steps} onChange={(e) => setF({ ...f, steps: e.target.value })} /></Field></div>
        <Field label="What Codex does best here"><Textarea value={f.codex} onChange={(e) => setF({ ...f, codex: e.target.value })} /></Field>
        <Field label="What Claude does best here"><Textarea value={f.claude} onChange={(e) => setF({ ...f, claude: e.target.value })} /></Field>
        <Field label="Tools that worked" hint="One per line"><Textarea value={f.tools} onChange={(e) => setF({ ...f, tools: e.target.value })} /></Field>
        <Field label="Lessons" hint="One per line"><Textarea value={f.lessons} onChange={(e) => setF({ ...f, lessons: e.target.value })} /></Field>
      </div>
    </Modal>
  );
}
