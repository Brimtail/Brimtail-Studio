import { useEffect, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { Archive, ArchiveRestore, Check, Download, History, Library as LibraryIcon, Link2, Network, Lock, Pin, PinOff, Plus, Search, Trash2, Upload, X } from "lucide-react";
import type { Memory, MemoryCategory, MemoryRevision, Verification } from "@brimtail/shared-types";
import { MEMORY_CATEGORIES, MEMORY_TEMPLATES, VERIFICATION, type MemoryTemplate } from "@brimtail/shared-types";
import { download, rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, Field, Input, Modal, NoProject, Select, Tabs, Textarea, agentTone, cn, statusTone, ask } from "../components/ui";

import { BulkBar, ContextPreview, MemoryHealth } from "./MemoryTools";
import { Attachments, GroupFilter, LockControls, PathCrumbs, Properties, SourceChat } from "../components/MemoryExtras";
import { LinkingEditor, MemoryText, Outline } from "../components/MemoryText";
import { FolderCopyButton, SmartListPicker } from "../components/VaultTools";

type View = "all" | "pinned" | "review" | "rejected" | "archived" | "health" | "agent";

export default function MemoryPage() {
  const { project, pageArg } = useApp();
  const act = useAction();
  const [view, setView] = useState<View>("all");
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [group, setGroup] = useState("");
  const [smart, setSmart] = useState("");
  const [selected, setSelected] = useState<string | null>(pageArg && pageArg !== "new" ? pageArg : null);
  const [creating, setCreating] = useState(pageArg === "new");
  const [checked, setChecked] = useState<string[]>([]);
  useEffect(() => setChecked([]), [view, q, category, project?.id]);
  const fileRef = useRef<HTMLInputElement>(null);

  const params: Record<string, unknown> = { project_id: project?.id, category: category || undefined };
  if (view === "archived") params.includeArchived = true;
  if (group) params.path = group;
  if (view === "pinned") params.pinnedOnly = true;
  if (view === "review") params.review_status = "pending_review";
  if (view === "rejected") params.review_status = "rejected";
  const tool = view === "health" || view === "agent";
  const list = useRpc<Memory[]>(project && !tool && !q.trim() && !smart ? "memories.list" : null, params, ["memories"]);
  const smartList = useRpc<Memory[]>(project && !tool && smart ? "queries.run" : null, { project_id: project?.id, id: smart }, ["memories"]);
  const sem = useRpc<{ available: boolean; total: number | null; indexed: number | null; error: string | null }>(project ? "memories.semantic_status" : null, { project_id: project?.id }, ["memories"]);
  const search = useRpc<(Memory & { snippet: string; match?: "words" | "meaning" | "both" })[]>(project && !tool && q.trim() ? "memories.search" : null, { project_id: project?.id, query: q, category: category || undefined, includeArchived: view === "archived" }, ["memories"]);
  if (!project) return <NoProject />;

  let items: (Memory & { snippet?: string; match?: "words" | "meaning" | "both" })[] = (q.trim() ? search.data : smart ? smartList.data : list.data) ?? [];
  // A smart list narrows whatever else is chosen (search words, category, group).
  if (smart && q.trim()) {
    const ok = new Set((smartList.data ?? []).map((m) => m.id));
    items = items.filter((m) => ok.has(m.id));
  }
  if (smart && category) items = items.filter((m) => m.category === category);
  if (smart && group && !q.trim()) items = items.filter((m) => m.path === group || (m.path ?? "").startsWith(group + "/"));
  if (view === "archived") items = items.filter((m) => m.archived);
  // Search results: keep only the chosen group (and what's inside it).
  if (group && q.trim()) items = items.filter((m) => m.path === group || (m.path ?? "").startsWith(group + "/"));
  if (view === "rejected") items = items.filter((m) => m.review_status === "rejected");
  const toggle = (id: string) => setChecked((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const doExport = async (format: "json" | "markdown") => {
    const r = await act(() => rpc<{ content: string }>("memories.export", { project_id: project.id, format }));
    if (r) download(`${project.name.replace(/\W+/g, "-")}-memory.${format === "json" ? "json" : "md"}`, r.content);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <div className="relative min-w-48 max-w-80 flex-1">
          <Search size={14} className="absolute left-2.5 top-2 text-muted" />
          <Input
            className="pl-8"
            placeholder={sem.data?.available ? "Search memories (words and meaning)…" : "Search memories (full text)…"}
            title={sem.data?.available ? `Finds memories by meaning too, with the local model (${sem.data.indexed ?? 0} of ${sem.data.total ?? 0} fingerprinted). Put words in "quotes" for an exact match.` : "Searches the words in your memories."}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        <Select className="w-48" value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="">All categories</option>
          {MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}
        </Select>
        <GroupFilter value={group} onChange={setGroup} />
        <SmartListPicker value={smart} onChange={setSmart} />
        <Tabs value={view} onChange={setView} items={[
            { value: "all", label: "All" },
            { value: "pinned", label: "Pinned" },
            { value: "review", label: "Needs review" },
            { value: "rejected", label: "Rejected" },
            { value: "archived", label: "Archived" },
            { value: "health", label: "Duplicates & conflicts" },
            { value: "agent", label: "What agents see" },
          ]} />
        <div className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => doExport("json")}><Download size={13} /> JSON</Button>
        <Button size="sm" variant="ghost" onClick={() => doExport("markdown")}><Download size={13} /> Markdown</Button>
        <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()}><Upload size={13} /> Import</Button>
        <FolderCopyButton />
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            const content = await f.text();
            const r = await act(() => rpc<{ imported: number; skipped: string[] }>("memories.import", { project_id: project.id, content }));
            if (r) act(async () => r, `Imported ${r.imported} memories for review${r.skipped.length ? `, skipped ${r.skipped.length}` : ""}`);
          }}
        />
        <Button size="sm" variant="primary" onClick={() => setCreating(true)}><Plus size={13} /> New memory</Button>
      </div>
      {!tool && <BulkBar ids={checked} allIds={items.map((m) => m.id)} onSelect={setChecked} onDone={() => setChecked([])} />}
      {view === "rejected" && <div className="border-b border-line px-4 py-1.5 text-[11px] text-muted">Rejected memories are hidden from both agents (search, context, links). Approve one to show it again.</div>}
      {view === "health" && <div className="min-h-0 flex-1"><MemoryHealth onOpen={(id) => { setView("all"); setSelected(id); }} /></div>}
      {view === "agent" && <div className="min-h-0 flex-1"><ContextPreview onOpen={(id) => { setView("all"); setSelected(id); }} /></div>}
      {!tool && <PanelGroup direction="horizontal" className="min-h-0 flex-1" autoSaveId="memory-panels">
        <Panel defaultSize={38} minSize={22}>
          <div className="h-full overflow-auto">
            {items.length === 0 && <Empty title={q ? "No matches" : "No memories here"}>{q ? "Try other words." : "Memories you or authorized agents save for this project appear here."}</Empty>}
            {items.map((m) => (
              <div key={m.id} role="button" tabIndex={0} onClick={() => setSelected(m.id)} onKeyDown={(e) => e.key === "Enter" && setSelected(m.id)} className={cn("block w-full cursor-pointer border-b border-line px-4 py-2.5 text-left transition-colors", selected === m.id ? "bg-hover" : "hover:bg-hover/50")}>
                <div className="flex items-center gap-1.5">
                  <input type="checkbox" className="accent-[var(--color-accent)]" checked={checked.includes(m.id)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(m.id)} aria-label={`Select ${m.title}`} />
                  {m.pinned && <Pin size={11} className="text-accent" />}
                  {m.locked && <Lock size={11} className="text-yellow-400" />}
                  <span className="flex-1 truncate font-medium">{m.title}</span>
                  {m.match === "meaning" && <span title="Found by meaning: it doesn't contain your search words"><Badge tone="purple">by meaning</Badge></span>}
                  <span className="text-[11px] text-muted">{fmtTime(m.updated_at)}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  <Badge>{label(m.category)}</Badge>
                  <Badge tone={agentTone(m.source_agent)}>{m.source_agent}</Badge>
                  <Badge tone={statusTone(m.verification)}>{m.verification}</Badge>
                  {m.review_status !== "approved" && <Badge tone={statusTone(m.review_status)}>{label(m.review_status)}</Badge>}
                </div>
                {m.path && <div className="mt-1"><PathCrumbs path={m.path} onPick={setGroup} /></div>}
                {m.snippet && <p className="mt-1 line-clamp-2 text-xs text-muted">{m.snippet}</p>}
              </div>
            ))}
          </div>
        </Panel>
        <PanelResizeHandle className="w-px bg-line hover:bg-accent transition-colors" />
        <Panel minSize={30}>
          {selected ? <MemoryDetail key={selected} id={selected} onGone={() => setSelected(null)} onOpen={setSelected} /> : <Empty title="Select a memory">Pick a memory to read, edit, link or review it. Tick several to review them together.</Empty>}
        </Panel>
      </PanelGroup>}
      <NewMemory open={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setSelected(id); }} />
    </div>
  );
}

function NewMemory({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const { project, toast } = useApp();
  const act = useAction();
  const blank = { title: "", content: "", category: "requirement" as MemoryCategory, tags: "", verification: "confirmed" as Verification, path: "", template: "" as MemoryTemplate | "" };
  const [f, setF] = useState(blank);
  useEffect(() => {
    if (open) setF(blank);
  }, [open]);
  // Picking a template fills the layout and category (you can still change both).
  const pickTemplate = (t: MemoryTemplate | "") => {
    if (!t) return setF({ ...f, template: "" });
    const tpl = MEMORY_TEMPLATES[t];
    setF({ ...f, template: t, category: tpl.category as MemoryCategory, content: f.content.trim() ? f.content : tpl.content });
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New memory"
      wide
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!f.title.trim() || !f.content.trim()}
            onClick={async () => {
              const { template, ...rest } = f;
              const input = { ...rest, ...(template ? { template } : {}), tags: f.tags.split(",").map((t) => t.trim()).filter(Boolean) };
              const r = await act(() => rpc<{ memory: Memory; similar: any[] }>("memories.create", { project_id: project!.id, input }), "Memory saved");
              if (r) {
                if (r.similar.length) toast(`Heads up: ${r.similar.length} similar memor${r.similar.length > 1 ? "ies" : "y"} found (possible duplicate/conflict)`);
                onCreated(r.memory.id);
              }
            }}
          >
            Save
          </Button>
        </>
      }
    >
      <Field label="Title"><Input autoFocus value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Template (optional)">
          <Select value={f.template} onChange={(e) => pickTemplate(e.target.value as MemoryTemplate | "")}>
            <option value="">None</option>
            {(Object.keys(MEMORY_TEMPLATES) as MemoryTemplate[]).map((k) => <option key={k} value={k}>{MEMORY_TEMPLATES[k].label}</option>)}
          </Select>
        </Field>
        <Field label="Group (optional)" hint="Nest with /, e.g. Game/Weapons/Sword"><Input value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} placeholder="Game/Weapons" /></Field>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Category"><Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as MemoryCategory })}>{MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</Select></Field>
        <Field label="Verification"><Select value={f.verification} onChange={(e) => setF({ ...f, verification: e.target.value as Verification })}>{VERIFICATION.map((c) => <option key={c} value={c}>{label(c)}</option>)}</Select></Field>
        <Field label="Tags (comma separated)"><Input value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} /></Field>
      </div>
      <Field label="Content" hint="Never paste passwords, API keys or tokens; they are rejected."><Textarea className="min-h-48 font-mono text-[12.5px]" value={f.content} onChange={(e) => setF({ ...f, content: e.target.value })} /></Field>
    </Modal>
  );
}

interface Detail {
  memory: Memory;
  related: (Memory & { relation: string })[];
  revisions: MemoryRevision[];
  similar: { id: string; title: string; kind: string }[];
  backlinks: { id: string; title: string; relation: string }[];
  unlinked: { id: string; title: string; excerpt: string }[];
}
interface Diff { from: number; to: number; title_changed: { from: string; to: string } | null; added: number; removed: number; lines: { op: "=" | "+" | "-"; text: string }[] }

function MemoryDetail({ id, onGone, onOpen }: { id: string; onGone: () => void; onOpen: (id: string) => void }) {
  const { project, projects, go } = useApp();
  const act = useAction();
  const d = useRpc<Detail>("memories.get", { project_id: project!.id, id }, ["memories"]);
  const [edit, setEdit] = useState<Partial<Memory> | null>(null);
  const [linking, setLinking] = useState(false);
  const [linkQ, setLinkQ] = useState("");
  const [relation, setRelation] = useState("related");
  const [copyTo, setCopyTo] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [diff, setDiff] = useState<Diff | null>(null);
  const linkResults = useRpc<Memory[]>(linking && linkQ.trim() ? "memories.search" : null, { project_id: project!.id, query: linkQ, limit: 8 });

  if (d.error) return <Empty title="Memory unavailable">{d.error}</Empty>;
  if (!d.data) return null;
  const m = d.data.memory;
  const p = { project_id: project!.id, id };
  const e = edit ?? m;

  return (
    <div className="h-full overflow-auto p-5 space-y-4">
      <div className="flex items-start gap-2">
        {edit ? (
          <Input className="text-base font-semibold" value={e.title} onChange={(x) => setEdit({ ...e, title: x.target.value })} />
        ) : (
          <h2 className="flex-1 text-base font-semibold">{m.title}</h2>
        )}
        <div className="flex shrink-0 gap-1">
          <Button size="icon" variant="ghost" title={m.pinned ? "Unpin" : "Pin"} onClick={() => act(() => rpc("memories.flags", { ...p, flags: { pinned: !m.pinned } }))}>{m.pinned ? <PinOff size={14} /> : <Pin size={14} />}</Button>
          <Button size="icon" variant="ghost" title={m.archived ? "Unarchive" : "Archive"} onClick={() => act(() => rpc("memories.flags", { ...p, flags: { archived: !m.archived } }))}>{m.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}</Button>
          <Button size="icon" variant="ghost" title="Show in graph (this memory and what's linked to it)" onClick={() => go("graph", `memory:${m.id}`)}><Network size={14} /></Button>
          {!m.locked && !m.properties?.library_item && (
            <Button size="icon" variant="ghost" title="Send to the shared library (all your projects can then use a copy, if you allow them)" onClick={() => act(() => rpc("library.add", { project_id: project!.id, memory_id: m.id }), "Added to the shared library")}><LibraryIcon size={14} /></Button>
          )}
          <Button size="icon" variant="ghost" title="History" onClick={() => setShowHistory(true)}><History size={14} /></Button>
          <LockControls m={m} />
          <Button size="icon" variant="ghost" title="Delete permanently" className="text-red-400" onClick={async () => (await ask("Permanently delete this memory and its history? This cannot be undone.")) && act(() => rpc("memories.delete", p), "Deleted").then(onGone)}><Trash2 size={14} /></Button>
        </div>
      </div>

      {m.review_status === "pending_review" && (
        <div className="flex items-center gap-2 rounded-md border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs">
          <span className="flex-1">Written by <b>{m.source_agent}</b>. Review before relying on it.</span>
          <Button size="sm" variant="primary" onClick={() => act(() => rpc("memories.update", { ...p, patch: { review_status: "approved" } }), "Approved")}><Check size={12} /> Approve</Button>
          <Button size="sm" variant="ghost" onClick={() => act(() => rpc("memories.update", { ...p, patch: { review_status: "rejected", verification: "outdated" } }), "Rejected")}><X size={12} /> Reject</Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {edit ? (
          <>
            <Select className="w-44" value={e.category} onChange={(x) => setEdit({ ...e, category: x.target.value as MemoryCategory })}>{MEMORY_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</Select>
            <Select className="w-36" value={e.verification} onChange={(x) => setEdit({ ...e, verification: x.target.value as Verification })}>{VERIFICATION.map((c) => <option key={c} value={c}>{label(c)}</option>)}</Select>
            <Input className="w-56" value={(e.tags ?? []).join(", ")} onChange={(x) => setEdit({ ...e, tags: x.target.value.split(",").map((t) => t.trim()).filter(Boolean) })} placeholder="tags" />
            <Input className="w-56" value={e.path ?? ""} onChange={(x) => setEdit({ ...e, path: x.target.value })} placeholder="group, e.g. Game/Weapons" />
          </>
        ) : (
          <>
            <Badge>{label(m.category)}</Badge>
            <Badge tone={statusTone(m.verification)}>{m.verification}</Badge>
            {m.tags.map((t) => <Badge key={t} tone="purple">#{t}</Badge>)}
          </>
        )}
      </div>
      {!edit && (m.path || m.conversation_id) && (
        <div className="flex flex-wrap items-center gap-3">
          <PathCrumbs path={m.path} />
          <SourceChat id={m.conversation_id} />
        </div>
      )}
      <Properties value={(edit ? e.properties : m.properties) ?? {}} editing={!!edit} onChange={(v) => setEdit({ ...e, properties: v })} />
      <div className="text-[11px] text-muted">
        From <Badge tone={agentTone(m.source_agent)}>{m.source_agent}</Badge> {m.source_session_id && <>session <span className="font-mono">{m.source_session_id}</span></>} · created {fmtTime(m.created_at)} · revision {m.revision} · updated {fmtTime(m.updated_at)}
      </div>

      {edit && !m.locked ? (
        <LinkingEditor className="min-h-64 font-mono text-[12.5px]" value={e.content ?? ""} onChange={(v) => setEdit({ ...e, content: v })} />
      ) : m.locked ? (
        <div className="prose-pre rounded-md border border-line bg-panel p-3.5 text-[13px] leading-relaxed text-muted">{m.content}</div>
      ) : (
        <>
          <Outline text={m.content} />
          <MemoryText text={m.content} linked={d.data.related ?? []} onOpen={onOpen} />
        </>
      )}
      <div className="flex gap-2">
        {edit ? (
          <>
            <Button
              variant="primary"
              size="sm"
              onClick={() =>
                act(
                  () => rpc("memories.update", { ...p, patch: { title: e.title, ...(m.locked ? {} : { content: e.content }), category: e.category, verification: e.verification, tags: e.tags, path: e.path ?? "", properties: e.properties ?? {} } }),
                  "Saved new revision",
                ).then((r) => r && setEdit(null))
              }
            >
              Save
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEdit(null)}>Cancel</Button>
          </>
        ) : (
          <Button size="sm" onClick={() => setEdit(m)}>Edit</Button>
        )}
      </div>

      <Attachments m={m} />

      {(d.data.similar ?? []).length > 0 && (
        <section>
          <h4 className="mb-1.5 text-xs font-semibold text-muted">Similar memories</h4>
          {(d.data.similar ?? []).map((x) => (
            <button key={x.id} className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-hover" onClick={() => onOpen(x.id)}>
              <Badge tone={x.kind === "possible_conflict" ? "red" : "yellow"}>{label(x.kind)}</Badge>
              <span className="truncate text-xs">{x.title}</span>
            </button>
          ))}
        </section>
      )}

      <section>
        <div className="mb-1.5 flex items-center justify-between">
          <h4 className="text-xs font-semibold text-muted">Connected memories</h4>
          <Button size="sm" variant="ghost" onClick={() => setLinking(!linking)}><Link2 size={12} /> Connect</Button>
        </div>
        {linking && (
          <div className="mb-2 space-y-1.5 rounded-md border border-line p-2">
            <div className="flex gap-2">
              <Input placeholder="Search a memory to link…" value={linkQ} onChange={(x) => setLinkQ(x.target.value)} />
              <Input className="w-36" value={relation} onChange={(x) => setRelation(x.target.value)} placeholder="relation" />
            </div>
            {(linkResults.data ?? []).filter((x) => x.id !== m.id).map((x) => (
              <button key={x.id} className="block w-full truncate rounded px-1.5 py-1 text-left text-xs hover:bg-hover" onClick={() => act(() => rpc("memories.connect", { project_id: project!.id, from_id: m.id, to_id: x.id, relation }), "Connected").then(() => setLinking(false))}>
                {x.title}
              </button>
            ))}
          </div>
        )}
        {(d.data.related ?? []).length === 0 && <p className="text-xs text-muted">No connections.</p>}
        {(d.data.related ?? []).map((r) => (
          <div key={r.id + r.relation} className="group flex items-center gap-2 rounded px-1.5 py-1 hover:bg-hover">
            <Badge tone="purple">{r.relation}</Badge>
            <button className="flex-1 truncate text-left text-xs" onClick={() => onOpen(r.id)}>{r.title}</button>
            <button className="text-muted opacity-0 group-hover:opacity-100" title="Disconnect" onClick={() => act(() => rpc("memories.disconnect", { project_id: project!.id, from_id: m.id, to_id: r.id }))}><X size={12} /></button>
          </div>
        ))}
      </section>

      <section>
        <h4 className="mb-1.5 text-xs font-semibold text-muted">Links here ({(d.data.backlinks ?? []).length})</h4>
        {(d.data.backlinks ?? []).length === 0 ? (
          <p className="text-xs text-muted">Nothing links here yet.</p>
        ) : (
          (d.data.backlinks ?? []).map((b) => (
            <button key={b.id + b.relation} className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-hover" onClick={() => onOpen(b.id)}>
              <Badge tone="purple">{b.relation}</Badge>
              <span className="truncate text-xs">{b.title}</span>
            </button>
          ))
        )}
      </section>

      {(d.data.unlinked ?? []).length > 0 && (
        <section>
          <h4 className="mb-1.5 text-xs font-semibold text-muted">Mentioned but not linked ({(d.data.unlinked ?? []).length})</h4>
          {(d.data.unlinked ?? []).map((u) => (
            <div key={u.id} className="flex items-start gap-2 rounded px-1.5 py-1 hover:bg-hover">
              <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(u.id)}>
                <div className="truncate text-xs font-medium">{u.title}</div>
                <div className="line-clamp-2 text-[11px] text-muted">{u.excerpt}</div>
              </button>
              <Button size="sm" variant="ghost" title={`Turn the mention in "${u.title}" into a [[link]]`} onClick={() => act(() => rpc("memories.link_mention", { project_id: project!.id, from_id: u.id, to_id: m.id }), "Linked")}>
                <Link2 size={12} /> Link
              </Button>
            </div>
          ))}
        </section>
      )}

      {projects.length > 1 && (
        <section className="rounded-md border border-line p-2.5">
          <h4 className="mb-1 text-xs font-semibold text-muted">Share with another project</h4>
          <p className="mb-2 text-[11px] text-muted">Cross-project sharing is off by default. This makes an explicit copy, recorded in both activity logs.</p>
          <div className="flex gap-2">
            <Select value={copyTo} onChange={(x) => setCopyTo(x.target.value)}>
              <option value="">Choose project…</option>
              {projects.filter((x) => x.id !== project!.id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
            <Button size="sm" disabled={!copyTo} onClick={() => act(() => rpc("memories.copy_to_project", { ...p, to_project_id: copyTo }), "Copied to project")}>Copy</Button>
          </div>
        </section>
      )}

      <Modal open={showHistory} onClose={() => { setShowHistory(false); setDiff(null); }} title="Revision history" wide>
        {(d.data.revisions ?? []).map((r) => (
          <div key={r.id} className="rounded-md border border-line p-3">
            <div className="mb-1 flex items-center gap-2 text-xs">
              <b>Revision {r.revision}</b>
              <Badge tone={agentTone(r.changed_by)}>{r.changed_by}</Badge>
              <span className="text-muted">{fmtTime(r.created_at)}</span>
              <div className="flex-1" />
              {r.revision > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => (diff?.to === r.revision ? setDiff(null) : act(() => rpc<Diff>("memories.diff", { ...p, from: r.revision - 1, to: r.revision })).then((x) => x && setDiff(x)))}
                >
                  {diff?.to === r.revision ? "Hide changes" : "What changed"}
                </Button>
              )}
              {r.revision !== m.revision && <Button size="sm" variant="ghost" onClick={() => act(() => rpc("memories.restore", { ...p, revision: r.revision }), "Restored as new revision").then(() => setShowHistory(false))}>Restore</Button>}
            </div>
            {diff?.to === r.revision ? (
              <div>
                {diff.title_changed && <p className="mb-1 text-xs">Title: <s className="text-red-400">{diff.title_changed.from}</s> → <b className="text-emerald-400">{diff.title_changed.to}</b></p>}
                <p className="mb-1 text-[11px] text-muted">Changes from revision {diff.from}: <span className="text-emerald-400">+{diff.added}</span> <span className="text-red-400">−{diff.removed}</span> lines</p>
                <pre className="max-h-60 overflow-auto rounded border border-line font-mono text-[11.5px]">
                  {diff.lines.map((l, i) => (
                    <div key={i} className={l.op === "+" ? "bg-emerald-500/10 text-emerald-300" : l.op === "-" ? "bg-red-500/10 text-red-300" : "text-muted"}>
                      {l.op === "=" ? " " : l.op} {l.text}
                    </div>
                  ))}
                </pre>
              </div>
            ) : (
              <>
                <div className="text-xs font-medium">{r.title}</div>
                <pre className="prose-pre mt-1 max-h-40 overflow-auto font-mono text-[11.5px] text-muted">{r.content}</pre>
              </>
            )}
          </div>
        ))}
      </Modal>
    </div>
  );
}
