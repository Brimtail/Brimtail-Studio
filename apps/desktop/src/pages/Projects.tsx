import { useEffect, useState } from "react";
import { OpenInVsCode } from "../components/OpenInVsCode";
import { ConnectChat } from "../components/ConnectChat";
import { SetupCard, setupLines, type SetupItem } from "../components/Setup";
import { ComputerCard } from "../components/ComputerControl";
import { EditKind } from "../components/EditKind";
import { parsePasted } from "./Rules";
import { ConnectedChats } from "../components/ConnectedChats";
import { Copy, KeyRound, Plus, ShieldOff, SlidersHorizontal, Trash2 } from "lucide-react";
import type { AgentId, Permission, Project, Session } from "@brimtail/shared-types";
import { PERMISSIONS } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Textarea, agentTone, cn, statusTone } from "../components/ui";

export default function ProjectsPage() {
  const { project, setProjectId } = useApp();
  const act = useAction();
  const [creating, setCreating] = useState(false);
  const all = useRpc<Project[]>("projects.list", { include_archived: true }, ["projects"]);

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle="Each project is fully isolated: its own memory, tasks, sessions, conversations, graph and logs."
        actions={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus size={14} /> New project
          </Button>
        }
      />
      <div className="grid grid-cols-[260px_1fr] gap-0 min-h-[calc(100vh-130px)]">
        <div className="border-r border-line p-2 space-y-0.5">
          {(all.data ?? []).map((p) => p.status === "archived" ? (
            <div key={p.id} className="flex items-center gap-2 px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{p.name}</div>
                <div className="truncate text-[11px] text-muted">Archived · {p.root_path ?? "No folder linked"}</div>
              </div>
              <Button size="sm" aria-label={`Restore ${p.name}`} onClick={async () => {
                const restored = await act(() => rpc<Project>("projects.update", { id: p.id, patch: { status: "active" } }), "Project restored");
                if (restored) setProjectId(restored.id);
              }}>Restore</Button>
            </div>
          ) : (
            <button
              key={p.id}
              onClick={() => setProjectId(p.id)}
              className={cn("w-full rounded-md px-2.5 py-2 text-left transition-colors", project?.id === p.id ? "bg-hover" : "hover:bg-hover/60")}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{p.name}</span>
              </div>
              <div className="truncate text-[11px] text-muted">{p.root_path ?? "No folder linked"}</div>
            </button>
          ))}
          {!all.data?.length && <p className="p-4 text-xs text-muted">No projects yet.</p>}
        </div>
        <div className="min-w-0 p-6">{project ? <ProjectDetail key={project.id} project={project} /> : <p className="text-muted">Create your first project to begin.</p>}</div>
      </div>
      <CreateProject
        open={creating}
        onClose={() => setCreating(false)}
        onCreate={async (input) => {
          const p = await act(() => rpc<Project>("projects.create", input), "Project created");
          if (p) {
            setProjectId(p.id);
            setCreating(false);
          }
        }}
      />
    </div>
  );
}

const EMPTY = { name: "", description: "", root_path: "", requirements: "", library: "off" };
interface Kind { id: string; name: string; description: string; builtin: boolean; projects: number; setup: SetupItem[] }
const BASE = "rs_base";
/** "Always start with the form" (this computer only). */
const FORM_FIRST = "brimtail.newProject.form";

/** First what kind of project it is, then its details; or straight to the form, with a rule set to pick. */
function CreateProject({ open, onClose, onCreate }: { open: boolean; onClose: () => void; onCreate: (i: any) => void }) {
  const [kind, setKind] = useState<string | null>(null);
  const [form, setForm] = useState(false); // skipped the kinds: the form with a Rule set list
  const [always, setAlways] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [f, setF] = useState(EMPTY);
  const [own, setOwn] = useState({ name: "", rules: "", setup: "" });
  const sets = useRpc<Kind[]>(open ? "rules.list" : null, {});
  useEffect(() => {
    if (!open) return;
    const first = localStorage.getItem(FORM_FIRST) === "1";
    setAlways(first);
    setForm(first);
    setKind(first ? BASE : null);
    setEditing(null);
    setF(EMPTY);
    setOwn({ name: "", rules: "", setup: "" });
  }, [open]);
  const all = sets.data ?? [];
  const picked = all.find((r) => r.id === kind);
  const isOwn = kind === "own";
  const tile = (id: string, name: string, text: string) => (
    <div key={id} className="relative">
      <button onClick={() => setKind(id)} className="h-full w-full rounded-lg border border-line p-3 text-left hover:border-accent hover:bg-hover/50">
        <div className={cn("font-medium", id !== "own" && "pr-12")}>{name}</div>
        <div className="mt-1 text-[11px] text-muted">{text}</div>
      </button>
      {id !== "own" && <Button size="sm" variant="ghost" className="absolute right-1.5 top-1.5" aria-label={`Edit ${name}`} onClick={() => setEditing(id)}>Edit</Button>}
    </div>
  );
  if (open && editing) return <EditKind id={editing} projects={all.find((r) => r.id === editing)?.projects ?? 0} onClose={() => (setEditing(null), sets.reload())} />;
  const create = () =>
    onCreate({
      ...f,
      root_path: f.root_path.trim() || null,
      ...(isOwn ? { own: { name: own.name, description: "", sections: parsePasted(own.rules), setup: setupLines(own.setup) } } : { rule_set_id: kind }),
    });
  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title={!kind ? "New project: what are you making?" : form ? "New project" : isOwn ? "New project: your own kind" : `New project: ${picked?.name ?? ""}`}
      footer={
        <>
          {kind ? (
            <Button variant="ghost" className="mr-auto" onClick={() => (setKind(null), setForm(false))}>{form ? "Choose a kind instead" : "Back"}</Button>
          ) : (
            <Button variant="ghost" className="mr-auto" onClick={() => (setForm(true), setKind(BASE))}>Skip, just show me the form</Button>
          )}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          {kind && <Button variant="primary" disabled={!f.name.trim() || (isOwn && !own.name.trim())} onClick={create}>Create</Button>}
        </>
      }
    >
      {!kind ? (
        <div className="grid grid-cols-2 gap-2">
          {all.filter((r) => r.id !== BASE).map((r) => tile(r.id, r.name, r.description || "Your own kind of project."))}
          {tile(BASE, "Something else", "Only the shared rules, nothing for one kind of project.")}
          {tile("own", "Create your own", "Write your own rules and your own setup list. You can use it again for other projects.")}
        </div>
      ) : (
        <div className="space-y-3">
          {isOwn && (
            <>
              <Field label="What do you call this kind of project?"><Input autoFocus value={own.name} onChange={(e) => setOwn({ ...own, name: e.target.value })} placeholder="e.g. YouTube video" /></Field>
              <Field label="Your setup list (optional)" hint="One step per line. After a colon you can say why."><Textarea className="min-h-24" value={own.setup} onChange={(e) => setOwn({ ...own, setup: e.target.value })} placeholder={"Put the recordings in the folder: the agents can only use what's there\nChoose the music"} /></Field>
              <Field label="Your rules (optional)" hint={'Start each part with a "## Heading". The shared Base rules are always included.'}><Textarea className="min-h-24 font-mono text-xs" value={own.rules} onChange={(e) => setOwn({ ...own, rules: e.target.value })} placeholder={"## Style\n- Keep it short"} /></Field>
              {own.rules.trim() && !parsePasted(own.rules).length && <p className="text-xs text-yellow-500">No "## Heading" with text under it yet, so these rules would be left out.</p>}
              <div className="border-t border-line" />
            </>
          )}
          <Field label="Name"><Input autoFocus={!isOwn} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Project Brimtail" /></Field>
          <Field label="Description"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <Field label="Project folder (optional)" hint="Absolute path. File Explorer and Terminal are restricted to this folder."><Input value={f.root_path} onChange={(e) => setF({ ...f, root_path: e.target.value })} placeholder="C:\Users\you\Projects\my-app" /></Field>
          <Field label="Requirements"><Textarea value={f.requirements} onChange={(e) => setF({ ...f, requirements: e.target.value })} placeholder="What you want, in your own words" /></Field>
          <Field label="Shared library" hint="What your other projects learned. You can change this any time under Shared Library, Access.">
            <Select value={f.library} onChange={(e) => setF({ ...f, library: e.target.value })}>
              <option value="off">Off: the agents can't see it</option>
              <option value="read">Read: they learn from your other projects</option>
              <option value="contribute">Read and add: they can also offer what they learn here (you say yes or no)</option>
            </Select>
          </Field>
          {form && (
            <>
              <Field label="Rule set" hint="What the agents are told about this kind of project. Base is in every set.">
                <div className="flex gap-2">
                  <Select value={kind} onChange={(e) => setKind(e.target.value)}>{all.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</Select>
                  <Button variant="ghost" onClick={(e) => (e.preventDefault(), setEditing(kind))}>Edit</Button>
                </div>
              </Field>
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" className="accent-[var(--accent)]" checked={always} onChange={(e) => { setAlways(e.target.checked); localStorage.setItem(FORM_FIRST, e.target.checked ? "1" : "0"); }} />
                Always start here, without the kinds
              </label>
            </>
          )}
          {!!picked?.setup.length && (
            <div className="rounded-md border border-line p-3 text-xs">
              <b>To get it going well, we suggest {picked.setup.length} things to set up</b>
              <p className="mt-0.5 text-muted">They're on the project's page after you create it, each with why. You can tick them off, or hide the list.</p>
              <ul className="mt-2 list-disc space-y-0.5 pl-5 text-muted">{picked.setup.map((x) => <li key={x.key}>{x.title}</li>)}</ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function ProjectDetail({ project }: { project: Project }) {
  const [connecting, setConnecting] = useState(false);
  const act = useAction();
  const [f, setF] = useState(project);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [typed, setTyped] = useState("");
  const dirty = (["name", "description", "root_path", "requirements", "progress"] as const).some((k) => (f[k] ?? "") !== (project[k] ?? ""));

  return (
    <div className="max-w-4xl space-y-5">
      {connecting && <ConnectChat project={project} onClose={() => setConnecting(false)} />}
      <SetupCard projectId={project.id} />
      <Card
        title="Project details"
        action={
          <div className="flex gap-2">
            {project.root_path && <OpenInVsCode />}
            <Button size="sm" variant="ghost" onClick={() => act(() => rpc("projects.update", { id: project.id, patch: { status: "archived" } }), "Project archived")}>Archive</Button>
            <Button size="sm" variant="ghost" className="text-red-400" onClick={() => setConfirmDelete(true)}><Trash2 size={13} /> Delete</Button>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="Folder"><Input value={f.root_path ?? ""} onChange={(e) => setF({ ...f, root_path: e.target.value })} placeholder="Not linked" /></Field>
          <div className="col-span-2"><Field label="Description"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field></div>
          <Field label="Requirements"><Textarea className="min-h-32" value={f.requirements} onChange={(e) => setF({ ...f, requirements: e.target.value })} /></Field>
          <Field label="Current progress"><Textarea className="min-h-32" value={f.progress} onChange={(e) => setF({ ...f, progress: e.target.value })} /></Field>
        </div>
        <ProjectRuleSet projectId={project.id} />
        <div className="mt-3 flex justify-end">
          <Button
            variant="primary"
            disabled={!dirty}
            onClick={() =>
              act(
                () => rpc("projects.update", { id: project.id, patch: { name: f.name, description: f.description, root_path: f.root_path?.trim() || null, requirements: f.requirements, progress: f.progress } }),
                "Saved",
              )
            }
          >
            Save changes
          </Button>
        </div>
      </Card>
      <ConnectedChats key={project.id} project={project} onAdd={() => setConnecting(true)} />
      <ComputerCard projectId={project.id} />
      <SessionsCard project={project} />
      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete project permanently?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button variant="danger" disabled={typed !== project.name} onClick={() => act(() => rpc("projects.delete", { id: project.id, confirm_name: typed }), "Project deleted").then(() => setConfirmDelete(false))}>
              Delete forever
            </Button>
          </>
        }
      >
        <p className="text-muted">This permanently deletes all memories, tasks, sessions, messages and history in <b className="text-fg">{project.name}</b>. Files in the project folder are not touched. This cannot be undone. Consider Archive instead.</p>
        <Field label={`Type "${project.name}" to confirm`}><Input value={typed} onChange={(e) => setTyped(e.target.value)} /></Field>
      </Modal>
    </div>
  );
}

function PermissionBoxes({ value, onChange }: { value: Permission[]; onChange: (v: Permission[]) => void }) {
  return (
    <div className="grid grid-cols-2 gap-1.5 rounded-md border border-line p-2.5">
      {PERMISSIONS.map((p) => (
        <label key={p} className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" className="accent-[var(--accent)]" checked={value.includes(p)} onChange={(e) => onChange(e.target.checked ? [...value, p] : value.filter((x) => x !== p))} />
          {p}
        </label>
      ))}
    </div>
  );
}

function SessionsCard({ project }: { project: Project }) {
  const act = useAction();
  const all = useRpc<Session[]>("sessions.list", { project_id: project.id }, ["sessions"]);
  // Workers come and go: only the ones running now are listed.
  const sessions = { data: all.data?.filter((x) => !x.worker || x.status === "authorized") };
  const ended = (all.data?.length ?? 0) - (sessions.data?.length ?? 0);
  const [editing, setEditing] = useState<{ session: Session; permissions: Permission[] } | null>(null);
  const [open, setOpen] = useState(false);
  const [issued, setIssued] = useState<any>(null);
  const [form, setForm] = useState<{ agent_id: AgentId; label: string; permissions: Permission[] }>({ agent_id: "claude", label: "", permissions: [...PERMISSIONS] });
  const [writeConfig, setWriteConfig] = useState(true);
  const canWrite = !!project.root_path;
  const agentName = form.agent_id === "codex" ? "Codex" : "Claude Code";
  const configFile = form.agent_id === "codex" ? ".codex\\config.toml" : ".mcp.json";

  return (
    <Card
      title="Authorized sessions"
      action={
        <Button size="sm" variant="primary" onClick={() => { setForm({ agent_id: "claude", label: "", permissions: [...PERMISSIONS] }); setOpen(true); }}>
          <KeyRound size={13} /> Authorize session
        </Button>
      }
    >
      <p className="mb-3 text-xs text-muted">
        Only sessions you authorize here can reach this project's memory. Each gets a private key bound to this project; agents can never change their project or permissions. Your other Claude and Codex chats stay out of Brimtail unless you import one yourself (Connected chats, above).
      </p>
      <div className="divide-y divide-line rounded-md border border-line">
        {(sessions.data ?? []).length === 0 && <p className="p-4 text-center text-xs text-muted">No sessions authorized for this project.</p>}
        {(sessions.data ?? []).map((s) => (
          <div key={s.id} className="flex items-center gap-3 px-3 py-2.5">
            <Badge tone={agentTone(s.agent_id)}>{s.agent_id}</Badge>
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{s.label || s.id}</div>
              <div className="text-[11px] text-muted">
                Authorized {fmtTime(s.authorized_at)} · last activity {fmtTime(s.last_activity_at)} · {s.permissions.length} permissions
              </div>
            </div>
            <Badge tone={statusTone(s.status)}>{s.status}</Badge>
            {s.status === "authorized" && <Badge tone={statusTone(s.activity_status)}>{label(s.activity_status)}</Badge>}
            {s.status === "authorized" && !s.worker && (
              <Button size="sm" variant="ghost" title="Choose what this session may do. Its key stays the same." onClick={() => setEditing({ session: s, permissions: [...s.permissions] })}>
                <SlidersHorizontal size={13} /> Edit permissions
              </Button>
            )}
            {s.status === "authorized" && (
              <Button size="sm" variant="ghost" className="text-red-400" onClick={() => act(() => rpc("sessions.revoke", { id: s.id }), "Session revoked: access cut immediately")}>
                <ShieldOff size={13} /> Revoke
              </Button>
            )}
          </div>
        ))}
      </div>
      {ended > 0 && <p className="mt-2 text-[11px] text-muted">{ended} worker{ended === 1 ? " has" : "s have"} finished here. Their access was removed when they were done.</p>}

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title={`Permissions for ${editing?.session.label || editing?.session.id || ""}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!editing?.permissions.length}
              onClick={async () => {
                const e = editing!;
                if (await act(() => rpc("sessions.permissions", { id: e.session.id, permissions: e.permissions }), "Permissions saved")) setEditing(null);
              }}
            >
              Save
            </Button>
          </>
        }
      >
        <p className="mb-2 text-xs text-muted">This takes effect straight away and the key stays the same. To take away all access, use Revoke instead.</p>
        {editing && <PermissionBoxes value={editing.permissions} onChange={(permissions) => setEditing({ ...editing, permissions })} />}
      </Modal>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={`Authorize a session for ${project.name}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!form.permissions.length}
              onClick={async () => {
                const r = await act(() => rpc("sessions.authorize", { project_id: project.id, ...form, write_config: canWrite && writeConfig }));
                if (r) {
                  setOpen(false);
                  setIssued(r);
                }
              }}
            >
              Authorize
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <Field label="Agent">
            <Select value={form.agent_id} onChange={(e) => setForm({ ...form, agent_id: e.target.value as AgentId })}>
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
            </Select>
          </Field>
          <Field label="Label"><Input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="e.g. Claude – frontend" /></Field>
        </div>
        <Field label="Permissions">
          <PermissionBoxes value={form.permissions} onChange={(permissions) => setForm({ ...form, permissions })} />
        </Field>
        <div className="rounded-md border border-line p-2.5 text-xs">
          {canWrite ? (
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5 accent-[var(--accent)]" checked={writeConfig} onChange={(e) => setWriteConfig(e.target.checked)} />
              <span>
                <b>Connect {agentName} in this project's folder automatically</b>
                <span className="block text-muted">
                  Saves the key to <span className="font-mono">{project.root_path}\{configFile}</span>. {agentName} chats you open in that folder can then use this project's memory; chats in other folders can't. The key never goes through chat or the clipboard.
                </span>
              </span>
            </label>
          ) : (
            <span className="text-muted">Link a folder to this project to connect {agentName} automatically. Otherwise you'll get a config block to copy.</span>
          )}
        </div>
      </Modal>

      <Modal open={!!issued} onClose={() => setIssued(null)} title="Session authorized" wide footer={<Button variant="primary" onClick={() => setIssued(null)}>Done</Button>}>
        {issued?.config_file && (
          <div className="space-y-2 text-[13px]">
            <p className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5">
              Connected. Saved to <span className="font-mono">{issued.config_file}</span>.
            </p>
            {issued.session?.agent_id === "codex" ? (
              <ol className="list-decimal space-y-1 pl-5 text-xs text-muted">
                <li>Keep Brimtail Studio open. Agents can only reach it while the app is running.</li>
                <li>Fully close and reopen the Codex app, then start a <b>new</b> chat with <span className="font-mono">{project.root_path}</span> as its folder.</li>
                <li>If Codex asks whether to trust this folder, say yes. Folder settings only load for trusted folders.</li>
                <li>Ask Codex to call <span className="font-mono">session_whoami</span>. It should name this project.</li>
              </ol>
            ) : (
              <ol className="list-decimal space-y-1 pl-5 text-xs text-muted">
                <li>Keep Brimtail Studio open. Agents can only reach it while the app is running.</li>
                <li>Fully restart the Claude app, then start a <b>new</b> Code session with <span className="font-mono">{project.root_path}</span> as its folder.</li>
                <li>When Claude Code asks whether to use the <b>brimtail-studio</b> MCP server from .mcp.json, approve it.</li>
                <li>Ask Claude to call <span className="font-mono">session_whoami</span>. It should name this project.</li>
              </ol>
            )}
            <p className="text-[11px] text-muted">To disconnect, revoke this session here. Access stops immediately, even though the file stays.</p>
          </div>
        )}
        {issued && !issued.config_file && (
          <>
            <p className="rounded-md border border-yellow-500/30 bg-yellow-500/10 p-2.5 text-xs">
              This key is shown <b>once</b>. It grants access to <b>{project.name}</b> only. Don't share it; revoke the session to cut access.
            </p>
            <CopyBlock label="Session key" text={issued.token} />
            {issued.mcp_config?.json && <CopyBlock label="Claude Code: .mcp.json" text={issued.mcp_config.json} />}
            {issued.mcp_config?.command && <CopyBlock label="Claude Code: command" text={issued.mcp_config.command} />}
            {issued.mcp_config?.toml && <CopyBlock label="Codex: config.toml" text={issued.mcp_config.toml} />}
          </>
        )}
      </Modal>
    </Card>
  );
}

export function CopyBlock({ label: l, text }: { label: string; text: string }) {
  const { toast } = useApp();
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="text-xs font-medium text-muted">{l}</span>
        <Button size="sm" variant="ghost" onClick={() => navigator.clipboard.writeText(text).then(() => toast("Copied"))}>
          <Copy size={12} /> Copy
        </Button>
      </div>
      <pre className="prose-pre max-h-48 overflow-auto rounded-md border border-line bg-panel-2 p-2.5 font-mono text-[11.5px]">{text}</pre>
    </div>
  );
}

/** Which rule set the project uses; switching it updates the agents' rules straight away. */
function ProjectRuleSet({ projectId }: { projectId: string }) {
  const act = useAction();
  const { go } = useApp();
  const sets = useRpc<{ id: string; name: string }[]>("rules.list", {}, ["team"]);
  const cur = useRpc<{ rule_set_id: string }>("rules.project", { project_id: projectId }, ["team"]);
  return (
    <div className="mt-3 flex items-center gap-2 text-xs">
      <span className="text-muted">Rule set</span>
      <Select className="w-56" value={cur.data?.rule_set_id ?? "rs_base"} onChange={(e) => act(() => rpc("rules.set_project", { project_id: projectId, id: e.target.value }), "Rule set changed").then(cur.reload)}>
        {(sets.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </Select>
      <Button size="sm" variant="ghost" onClick={() => go("rules")}>Edit rules</Button>
    </div>
  );
}
