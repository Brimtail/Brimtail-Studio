// The shared library: what earlier projects learned (memories, lessons, examples you approved),
// which projects may use it, offers from the agents waiting for you, and the library's own graph.
import { useEffect, useRef, useState } from "react";
import Graph from "graphology";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { Check, Copy, Search, Trash2, X } from "lucide-react";
import { NODE_COLORS } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Input, PageHeader, Select, Tabs, Toggle, cn, ask } from "../components/ui";

interface Item {
  id: string; kind: "memory" | "lesson" | "example"; title: string; content: string; category: string; skill: string | null; tags: string[];
  source_project_id: string | null; source_project_name: string; contributed_by: string; uses: number; updated_at: string; copies: { project_id: string; name: string; copied_at: string }[];
}
type Tab = "browse" | "waiting" | "access" | "graph";
const KIND_TONE: Record<string, string> = { lesson: "green", example: "yellow", memory: "purple" };

export default function LibraryPage() {
  const [tab, setTab] = useState<Tab>("browse");
  const waiting = useRpc<unknown[]>("library.proposals", {}, ["library"]);
  const n = waiting.data?.length ?? 0;
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Shared library"
        subtitle="One library for all your projects: lessons, examples and memories you approved. A project's agents can use it only if you allow it below, and they get copies that say where they came from."
      />
      <div className="px-6 pt-3">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: "browse", label: "Browse" },
            { value: "waiting", label: <span className="flex items-center gap-1.5">Waiting for you {n > 0 && <Badge tone="purple">{n}</Badge>}</span> },
            { value: "access", label: "Access" },
            { value: "graph", label: "Graph" },
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-6 pt-4">
        {tab === "browse" && <Browse />}
        {tab === "waiting" && <Waiting />}
        {tab === "access" && <Access />}
        {tab === "graph" && <LibraryGraph />}
      </div>
    </div>
  );
}

function Browse() {
  const { project, go } = useApp();
  const act = useAction();
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("");
  const items = useRpc<Item[]>("library.list", { query: q || undefined, kind: kind || undefined }, ["library"]);
  const [open, setOpen] = useState<string | null>(null);
  const cur = items.data?.find((i) => i.id === open) ?? null;
  return (
    <div className="flex gap-4">
      <div className="w-[26rem] shrink-0">
        <div className="mb-2 flex gap-2">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-2.5 top-2 text-muted" />
            <Input className="pl-8" placeholder="Search the library" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <Select className="w-32" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">Everything</option>
            <option value="lesson">Lessons</option>
            <option value="example">Examples</option>
            <option value="memory">Memories</option>
          </Select>
        </div>
        {(items.data ?? []).length === 0 ? (
          <Empty title={q ? "No matches" : "The library is empty"}>{q ? "Try other words." : 'Open a memory in the Memory Vault and press "Send to library", or let a project contribute (Access tab).'}</Empty>
        ) : (
          <div className="divide-y divide-line rounded-md border border-line">
            {items.data!.map((i) => (
              <button key={i.id} onClick={() => setOpen(i.id)} className={cn("block w-full px-3 py-2 text-left text-xs", open === i.id ? "bg-hover" : "hover:bg-hover/50")}>
                <div className="flex items-center gap-1.5">
                  <Badge tone={KIND_TONE[i.kind]}>{i.kind}</Badge>
                  <span className="flex-1 truncate font-medium">{i.title}</span>
                </div>
                <div className="mt-1 text-[11px] text-muted">
                  {i.skill ? `${label(i.skill)} · ` : ""}from {i.source_project_name || "?"} · used in {i.copies.length} project(s)
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        {cur ? (
          <Card
            title={cur.title}
            action={
              <div className="flex gap-1">
                {project && cur.source_project_id === project.id && <span className="self-center text-[11px] text-muted">From this project</span>}
                {project && cur.source_project_id !== project.id && (
                  <Button size="sm" variant="primary" disabled={cur.copies.some((c) => c.project_id === project.id)} onClick={() => act(() => rpc<{ memory_id: string }>("library.copy", { project_id: project.id, id: cur.id }), `Copied into ${project.name}`).then((r) => r && go("memory", r.memory_id))}>
                    <Copy size={12} /> {cur.copies.some((c) => c.project_id === project.id) ? "Already in this project" : `Copy into ${project.name}`}
                  </Button>
                )}
                <Button size="icon" variant="ghost" className="text-red-400" title="Remove from the library (copies in projects stay)" onClick={async () => (await ask(`Remove "${cur.title}" from the library? Copies already in projects stay.`)) && act(() => rpc("library.delete", { id: cur.id }), "Removed").then(() => setOpen(null))}>
                  <Trash2 size={13} />
                </Button>
              </div>
            }
          >
            <div className="mb-2 flex flex-wrap gap-1 text-[11px]">
              <Badge tone={KIND_TONE[cur.kind]}>{cur.kind}</Badge>
              <Badge>{label(cur.category)}</Badge>
              {cur.skill && <Badge tone="blue">{label(cur.skill)}</Badge>}
              <span className="text-muted">from {cur.source_project_name} · added by {cur.contributed_by} · {fmtTime(cur.updated_at)}</span>
            </div>
            <pre className="whitespace-pre-wrap rounded-md border border-line bg-bg/40 p-3 text-xs">{cur.content}</pre>
            {cur.copies.length > 0 && <p className="mt-2 text-[11px] text-muted">Copied into: {cur.copies.map((c) => c.name).join(", ")}</p>}
          </Card>
        ) : (
          <Empty title="Pick an item">Read it, or copy it into the open project.</Empty>
        )}
      </div>
    </div>
  );
}

function Waiting() {
  const act = useAction();
  const list = useRpc<{ id: string; project_name: string; title: string; content: string; category: string; proposed_by: string; note: string; created_at: string }[]>("library.proposals", {}, ["library"]);
  if (!(list.data ?? []).length) return <Empty title="Nothing waiting">When an agent in a project you allowed to contribute offers something, it waits here for you.</Empty>;
  return (
    <div className="space-y-3">
      {list.data!.map((p) => (
        <Card key={p.id} title={p.title} action={
          <div className="flex gap-1">
            <Button size="sm" variant="primary" onClick={() => act(() => rpc("library.decide", { id: p.id, approve: true }), "Added to the library")}><Check size={12} /> Add to library</Button>
            <Button size="sm" variant="ghost" onClick={() => act(() => rpc("library.decide", { id: p.id, approve: false }), "Rejected")}><X size={12} /> Reject</Button>
          </div>
        }>
          <p className="mb-2 text-[11px] text-muted">{label(p.category)} · offered by {p.proposed_by} from {p.project_name} · {fmtTime(p.created_at)}{p.note ? ` · "${p.note}"` : ""}</p>
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-bg/40 p-3 text-xs">{p.content}</pre>
        </Card>
      ))}
    </div>
  );
}

function Access() {
  const act = useAction();
  const { settings, updateSettings } = useApp();
  const list = useRpc<{ project_id: string; name: string; level: string }[]>("library.access", {}, ["library", "projects"]);
  const auto = settings?.library_autofill ?? true;
  return (
    <div className="space-y-4">
    <Card title="Fill the library automatically">
      <div className="flex items-start gap-3">
        <Toggle
          checked={auto}
          onChange={(v) => act(async () => {
            await updateSettings({ library_autofill: v });
            if (v) await rpc("library.sync");
          }, v ? "Auto-fill on: every memory is now also in the library" : "Auto-fill off")}
        />
        <p className="text-xs text-muted">
          On: every memory of every project is also kept in the library, with a note saying which project it came from, and stays up to date when it changes.
          Locked, rejected and archived notes stay out. When a memory is deleted, its automatic library copy goes too. Agents still read the library only in projects you allow below.
        </p>
      </div>
    </Card>
    <Card title="Which projects may use the library">
      <p className="mb-3 text-xs text-muted">
        Off: the agents can't see the library. Read: they search it and copy what helps into the project. Read + contribute: they can also offer the project's best lessons and examples, and each offer waits for you in "Waiting for you".
      </p>
      <div className="divide-y divide-line">
        {(list.data ?? []).map((p) => (
          <div key={p.project_id} className="flex items-center gap-3 py-2 text-sm">
            <span className="flex-1">{p.name}</span>
            <Select className="w-48" value={p.level} onChange={(e) => act(() => rpc("library.set_access", { project_id: p.project_id, level: e.target.value }), "Access saved").then(list.reload)}>
              <option value="off">Off</option>
              <option value="read">Read</option>
              <option value="contribute">Read + contribute</option>
            </Select>
          </div>
        ))}
      </div>
    </Card>
    </div>
  );
}

const TYPE_COLOR: Record<string, string> = { lesson: NODE_COLORS.lesson, example: NODE_COLORS.example, memory: NODE_COLORS.shared_memory, skill: NODE_COLORS.conversation, project: "#64748b" };

function LibraryGraph() {
  const data = useRpc<{ nodes: { id: string; label: string; type: string }[]; edges: { id: string; source: string; target: string; label: string }[] }>("library.graph", {}, ["library"]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const d = data.data;
    if (!d || !box.current || !d.nodes.length) return;
    const css = getComputedStyle(document.documentElement);
    const text = css.getPropertyValue("--text").trim() || "#e6e6ea", line = css.getPropertyValue("--border").trim() || "#3a3a44";
    const g = new Graph({ multi: true, type: "directed" });
    // Only projects and skills keep their name on screen: hundreds of names at once can't be read.
    d.nodes.forEach((n, i) => g.addNode(n.id, { label: n.type === "skill" ? label(n.label) : n.label, big: n.type === "project" || n.type === "skill", x: Math.cos(i) * 10, y: Math.sin(i) * 10, size: n.type === "project" ? 10 : n.type === "skill" ? 7 : 4, color: TYPE_COLOR[n.type] ?? "#9ca3af" }));
    for (const e of d.edges) if (g.hasNode(e.source) && g.hasNode(e.target)) g.addEdgeWithKey(e.id, e.source, e.target, { size: 1, color: line });
    forceAtlas2.assign(g, { iterations: 200, settings: forceAtlas2.inferSettings(g) });
    let at: string | null = null; // the dot you point at
    const near = new Set<string>();
    const r = new Sigma(g, box.current, {
      labelColor: { color: text },
      labelRenderedSizeThreshold: 0,
      zIndex: true,
      defaultDrawNodeHover: (c, n, s) => {
        // Its name in a box, in the theme's own colours.
        c.font = `${s.labelWeight} ${s.labelSize}px ${s.labelFont}`;
        const w = c.measureText(n.label ?? "").width;
        c.fillStyle = css.getPropertyValue("--panel-2").trim() || "#222";
        c.beginPath(); c.roundRect(n.x - n.size - 4, n.y - 12, w + n.size * 2 + 16, 24, 6); c.fill();
        c.fillStyle = n.color;
        c.beginPath(); c.arc(n.x, n.y, n.size, 0, Math.PI * 2); c.fill();
        c.fillStyle = text;
        c.fillText(n.label ?? "", n.x + n.size + 5, n.y + s.labelSize / 3);
      },
      nodeReducer: (id, a) => {
        if (at && id !== at && !near.has(id)) return { ...a, label: "", color: line };
        return { ...a, label: a.big || id === at ? a.label : "", forceLabel: a.big };
      },
      edgeReducer: (id, a) => (!at ? a : g.hasExtremity(id, at) ? { ...a, color: text, zIndex: 1 } : { ...a, hidden: true }),
    });
    const point = (id: string | null) => {
      at = id;
      near.clear();
      if (id) g.forEachNeighbor(id, (x) => void near.add(x));
      r.refresh({ skipIndexation: true });
    };
    r.on("enterNode", (e) => point(e.node));
    r.on("leaveNode", () => point(null));
    return () => r.kill();
  }, [data.data]);
  if (data.data && !data.data.nodes.length) return <Empty title="Nothing in the library yet">Its graph shows items, the skills they belong to, the projects they came from and where they were copied.</Empty>;
  return (
    <div>
      <p className="mb-2 text-xs text-muted">What your projects learned, as a map. Each small dot is a lesson, an example or a memory, next to the project it came from. A skill joins what different projects learned about the same thing. Point at a dot to read it and see what it belongs to.</p>
      <div className="mb-2 flex gap-3 text-[11px] text-muted">
        {Object.entries(TYPE_COLOR).map(([t, c]) => (
          <span key={t} className="flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: c }} /> {label(t)}</span>
        ))}
      </div>
      <div ref={box} className="h-[60vh] rounded-md border border-line" />
    </div>
  );
}
