import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, Box, Crosshair, Expand, EyeOff, LocateFixed, Map as MapIcon, Pause, Play, Route, RotateCcw, Search, SlidersHorizontal, Sparkles, Square, Trash2, X } from "lucide-react";
import type { GraphData, GraphNode, GraphNodeType } from "@brimtail/shared-types";
import { GRAPH_NODE_TYPES } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, Input, NoProject, Select, Tabs, Toggle, agentTone, cn, ask, askText } from "../components/ui";
import ErrorBoundary from "../graph/GraphBoundary";
import FlatGraph from "../graph/FlatGraph";
import type { Caption } from "../graph/effects";
import { activityDays, clusterColor, clusterKey } from "../graph/layouts";
import { type ClusterBy, type GraphHandle, type GraphSettings, LEGEND, type Mode, type Motion, type Quality, STYLES, type Style, TINTS, type Tint, type View, readSettings } from "../graph/look";

const SpaceGraph = lazy(() => import("../graph/SpaceGraph")); // three.js is only loaded when 3D is used

/** One line saying what each view shows. */
const MODE_HELP: Record<Mode, string> = {
  global: "Everything in the project. Point at a dot to see its links; bigger dots are the important ones.",
  focus: "One item in the middle and a ring for every step away from it. Click any dot to move the focus there.",
  cluster: "Dots grouped by the option you pick. Point at a dot to see its links.",
  timeline: "Left to right in the order things were made, one row per kind. Press play to watch the project grow.",
};

/** A saved combination of filters ("saved view"), kept per project on this PC. */
interface SavedView { name: string; query: string; types: GraphNodeType[]; agent: string; session: string; since: string; mode: Mode; clusterBy: ClusterBy; depth: number; style?: Style; three_d?: boolean }
const viewsKey = (projectId: string) => `brimtail.graph.views.${projectId}`;
const loadViews = (projectId: string): SavedView[] => {
  try {
    return JSON.parse(localStorage.getItem(viewsKey(projectId)) ?? "[]");
  } catch {
    return [];
  }
};

/** Everything a dot is linked to, in either direction. */
function neighbors(d: GraphData): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>(d.nodes.map((n) => [n.id, new Set<string>()]));
  for (const e of d.edges) if (m.has(e.source) && m.has(e.target)) (m.get(e.source)!.add(e.target), m.get(e.target)!.add(e.source));
  return m;
}

/** Shortest path between two dots, following links in either direction (breadth-first). */
function shortestPath(near: Map<string, Set<string>>, from: string, to: string, allowed: (id: string) => boolean): string[] | null {
  const prev = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur === to) break;
    for (const n of near.get(cur) ?? []) if (!prev.has(n) && allowed(n)) (prev.set(n, cur), queue.push(n));
  }
  if (!prev.has(to)) return null;
  const out: string[] = [];
  for (let c: string | null = to; c; c = prev.get(c) ?? null) out.unshift(c);
  return out;
}

const OPENS: Record<string, string> = { memory: "memory", task: "tasks", session: "projects", message: "chat", conversation: "chat", artifact: "memory", handoff: "monitor", checkpoint: "monitor", file: "files", agent: "monitor" };

export default function GraphPage() {
  const { project, settings, updateSettings, go, toast, pageArg } = useApp();
  const rpcData = useRpc<GraphData & { layout: { node_id: string; x: number; y: number }[]; hidden_count?: number }>(project ? "graph.get" : null, { project_id: project?.id }, ["memories", "tasks", "sessions", "messages", "handoffs", "locks", "managed"]);
  const data = rpcData.data;
  const wrap = useRef<HTMLDivElement>(null);
  const handle = useRef<GraphHandle | null>(null);
  // Opened from "Show in graph" (pageArg = an id like memory:mem_x): start focused on it.
  const startAt = pageArg && pageArg.includes(":") ? pageArg : null;
  const [mode, setMode] = useState<Mode>(startAt ? "focus" : "global");
  const [focus, setFocus] = useState<string | null>(startAt);
  const [depth, setDepth] = useState(2);
  const [clusterBy, setClusterBy] = useState<ClusterBy>("agent");
  const [until, setUntil] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [selected, setSelected] = useState<GraphNode | null>(null);
  const [query, setQuery] = useState("");
  const [types, setTypes] = useState<Set<GraphNodeType>>(new Set(GRAPH_NODE_TYPES));
  const [agent, setAgent] = useState("");
  const [session, setSession] = useState("");
  const [since, setSince] = useState("");
  const [pathFrom, setPathFrom] = useState<GraphNode | null>(null);
  const [path, setPath] = useState<GraphNode[] | null>(null);
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewSel, setViewSel] = useState("");
  const [showMap, setShowMap] = useState(() => localStorage.getItem("brimtail.graph.minimap") !== "0");
  const [keyLinks, setKeyLinks] = useState(() => localStorage.getItem("brimtail.graph.keyLinks") !== "0");
  const [showLook, setShowLook] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [caption, setCaption] = useState<Caption | null>(null);
  useEffect(() => setViews(project ? loadViews(project.id) : []), [project?.id]);
  useEffect(() => { setSelected(null); setPath(null); setPathFrom(null); if (!startAt) setFocus(null); }, [project?.id]);

  // Settings are local while you interact; they're saved once you stop (no write per slider step).
  const calm = useMemo(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false, []);
  const [g, setG] = useState<GraphSettings>(() => readSettings(settings?.graph, calm));
  const loaded = useRef(!!settings?.graph);
  useEffect(() => {
    if (loaded.current || !settings?.graph) return;
    loaded.current = true;
    setG(readSettings(settings.graph, calm));
  }, [settings?.graph, calm]);
  const saving = useRef<{ timer: ReturnType<typeof setTimeout>; next: GraphSettings } | null>(null);
  const saveNow = useCallback(() => {
    if (!saving.current) return;
    clearTimeout(saving.current.timer);
    void updateSettings({ graph: saving.current.next });
    saving.current = null;
  }, [updateSettings]);
  const changeG = (patch: Partial<GraphSettings>) => {
    const next = { ...g, ...patch };
    if (patch.motion) next.animate = patch.motion !== "off";
    setG(next);
    if (saving.current) clearTimeout(saving.current.timer);
    saving.current = { next, timer: setTimeout(saveNow, 400) };
  };
  const saveRef = useRef(saveNow);
  saveRef.current = saveNow;
  useEffect(() => () => saveRef.current(), []); // leaving the page right after a change still saves it

  const sessions = useMemo(() => (data?.nodes ?? []).filter((n) => n.type === "session"), [data]);
  const near = useMemo(() => (data ? neighbors(data) : new Map<string, Set<string>>()), [data]);
  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data]);
  const timeRange = useMemo(() => {
    const ts = (data?.nodes ?? []).map((n) => (n.created_at ? Date.parse(n.created_at) : NaN)).filter((t) => !Number.isNaN(t));
    return ts.length ? { lo: Math.min(...ts), hi: Math.max(...ts) } : null;
  }, [data]);

  const visible = useMemo(() => {
    const from = since ? Date.parse(since) : null, to = mode === "timeline" ? until : null;
    return new Set(
      (data?.nodes ?? [])
        .filter((n) => {
          const t = n.created_at ? Date.parse(n.created_at) : null;
          if (!types.has(n.type)) return false;
          if (agent && n.agent !== agent && n.type !== "project") return false;
          if (session && n.session_id !== session && n.type !== "project" && n.type !== "agent") return false;
          return !(from && t && t < from) && !(to && t && t > to);
        })
        .map((n) => n.id),
    );
  }, [data, types, agent, session, since, mode, until]);
  const match = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? new Set((data?.nodes ?? []).filter((n) => n.label.toLowerCase().includes(q)).map((n) => n.id)) : null;
  }, [data, query]);
  const pathIds = useMemo(() => path?.map((n) => n.id).filter((id) => byId.has(id)) ?? null, [path, byId]);
  const focused = focus && byId.has(focus) ? focus : null;
  const view = useMemo<View>(
    () => ({ mode, style: g.style, clusterBy, focus: mode === "focus" ? focused : null, depth, visible, match, selected: selected?.id ?? null, path: pathIds, keyLinksOnly: keyLinks }),
    [mode, g.style, clusterBy, focused, depth, visible, match, selected, pathIds, keyLinks],
  );
  const threeD = g.three_d && mode !== "timeline";

  const switchMode = (m: Mode) => {
    setMode(m);
    setPlaying(false);
    if (m === "focus" && !focus && selected) setFocus(selected.id);
    if (m !== "focus") setFocus(null);
    if (m === "timeline") setUntil(null);
  };
  const onPick = useCallback((n: GraphNode | null) => {
    setSelected(n);
    if (n) setFocus((f) => (modeRef.current === "focus" ? n.id : f));
  }, []);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // Playback: sweep from the first item to the last in about 8 seconds.
  useEffect(() => {
    if (!playing || !timeRange) return;
    const step = (timeRange.hi - timeRange.lo) / 80 || 1;
    const t = setInterval(() => {
      setUntil((u) => {
        const next = (u ?? timeRange.lo) + step;
        if (next >= timeRange.hi) {
          setPlaying(false);
          return null;
        }
        return next;
      });
    }, 100);
    return () => clearInterval(t);
  }, [playing, timeRange]);

  // "Show in graph": once the data is in, open the item's card (only once).
  const shownArg = useRef(false);
  useEffect(() => {
    if (shownArg.current || !startAt || !byId.has(startAt)) return;
    shownArg.current = true;
    setSelected(byId.get(startAt)!);
  }, [byId, startAt]);

  const days = useMemo(() => (mode === "timeline" && data ? activityDays(data) : []), [mode, data]);
  const legend = useMemo<[string, string][]>(() => {
    if (mode !== "cluster" || !data) return LEGEND;
    const n = new Map<string, number>();
    for (const x of data.nodes) n.set(clusterKey(x, clusterBy), (n.get(clusterKey(x, clusterBy)) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, c], i) => [`${k} (${c})`, clusterColor(k, clusterBy, i)]);
  }, [mode, data, clusterBy]);

  if (!project) return <NoProject />;
  const empty = (data?.nodes.length ?? 0) <= 1;

  const findPath = (to: GraphNode) => {
    if (!pathFrom) return;
    const ids = shortestPath(near, pathFrom.id, to.id, (id) => visible.has(id));
    setPathFrom(null);
    if (!ids) {
      setPath(null);
      return toast(`No chain of links connects "${pathFrom.label}" and "${to.label}" (with the current filters).`, "error");
    }
    if (mode === "focus") switchMode("global");
    setPath(ids.map((id) => byId.get(id)!));
  };
  const jumpTo = () => {
    const hit = match && data?.nodes.find((n) => match.has(n.id) && visible.has(n.id));
    if (!hit) return;
    onPick(hit);
    setTimeout(() => handle.current?.flyTo(hit.id), 60);
  };
  const saveView = async () => {
    const name = (await askText("Name this view (the current filters, search and look):"))?.trim();
    if (!name) return;
    const next = [...views.filter((x) => x.name !== name), { name, query, types: [...types], agent, session, since, mode, clusterBy, depth, style: g.style, three_d: g.three_d }];
    setViews(next);
    localStorage.setItem(viewsKey(project.id), JSON.stringify(next));
    toast(`Saved view "${name}"`, "success");
  };
  const applyView = (name: string) => {
    const v = views.find((x) => x.name === name);
    if (!v) return;
    setQuery(v.query);
    setTypes(new Set(v.types));
    setAgent(v.agent);
    setSession(v.session);
    setSince(v.since);
    setDepth(v.depth);
    setClusterBy(v.clusterBy);
    switchMode(v.mode === "focus" ? "global" : v.mode);
    if (v.style) changeG({ style: v.style, three_d: !!v.three_d });
  };
  const deleteView = async (name: string) => {
    if (!(await ask(`Delete the saved view "${name}"?`))) return;
    const next = views.filter((x) => x.name !== name);
    setViews(next);
    localStorage.setItem(viewsKey(project.id), JSON.stringify(next));
  };
  const resetLayout = async () => {
    if (g.style === "clean" && mode === "global" && !threeD) await rpc("graph.clear_layout", { project_id: project.id });
    handle.current?.relayout();
  };
  const test = () => {
    setSelected(null);
    setShowLook(false);
    handle.current?.test();
  };
  const viewProps = data && { data, projectId: project.id, view, g, showMap: showMap && mode !== "timeline", onPick, onCaption: setCaption, handle };
  const flat = viewProps && <FlatGraph key={`2d-${project.id}`} {...viewProps} />;

  return (
    <div ref={wrap} className="flex h-full flex-col overflow-hidden bg-bg">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <div className="relative w-52">
          <Search size={14} className="absolute left-2.5 top-2 text-muted" />
          <Input className="pl-8" placeholder="Search (Enter to jump)" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && jumpTo()} />
        </div>
        <Tabs
          value={mode}
          onChange={switchMode}
          items={[
            { value: "global", label: "Global" },
            { value: "focus", label: "Focus" },
            { value: "cluster", label: "Cluster" },
            { value: "timeline", label: "Timeline" },
          ]}
        />
        {mode === "focus" && (
          <label className="flex items-center gap-1.5 text-xs text-muted" title="How many steps away from the focused dot to show">
            Depth <input type="range" min={1} max={4} value={depth} onChange={(e) => setDepth(Number(e.target.value))} /> {depth}
          </label>
        )}
        {mode === "cluster" && (
          <Select className="w-44" value={clusterBy} onChange={(e) => setClusterBy(e.target.value as ClusterBy)}>
            <option value="agent">Group by agent</option>
            <option value="type">Group by kind</option>
            <option value="kind">Group by category / status</option>
          </Select>
        )}
        {mode === "timeline" && timeRange && (
          <span className="flex items-center gap-1.5 text-xs text-muted">
            <Button size="icon" variant="ghost" title={playing ? "Pause" : "Play how the project grew"} onClick={() => { if (!playing && until === null) setUntil(timeRange.lo); setPlaying(!playing); }}>
              {playing ? <Pause size={14} /> : <Play size={14} />}
            </Button>
            <input
              type="range"
              min={timeRange.lo}
              max={timeRange.hi}
              step={Math.max(1, Math.round((timeRange.hi - timeRange.lo) / 200))}
              value={until ?? timeRange.hi}
              onChange={(e) => { setPlaying(false); const v = Number(e.target.value); setUntil(v >= timeRange.hi ? null : v); }}
              className="w-40"
            />
            <span className="w-28 tabular-nums">{until === null ? "Now" : fmtTime(new Date(until).toISOString())}</span>
          </span>
        )}
        <div className="flex-1" />
        <Bookmark size={13} className="text-muted" />
        <Select className="h-8 w-36" value={viewSel} onChange={(e) => { setViewSel(e.target.value); if (e.target.value) applyView(e.target.value); }} title="Saved views: your saved filters and look">
          <option value="">{views.length ? "Saved views…" : "No saved views"}</option>
          {views.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
        </Select>
        <Button size="sm" variant="ghost" onClick={saveView} title="Save the current filters, search and look as a view">Save view</Button>
        {viewSel && <Button size="icon" variant="ghost" title="Delete this saved view" onClick={() => { deleteView(viewSel); setViewSel(""); }}><Trash2 size={13} /></Button>}
        <Button size="icon" variant="ghost" title="Re-center the view" onClick={() => handle.current?.recenter()}><LocateFixed size={15} /></Button>
        <Button size="icon" variant="ghost" title="Put every dot back in its place (clears places you dragged)" onClick={resetLayout}><RotateCcw size={15} /></Button>
        <Button size="icon" variant={showMap ? "default" : "ghost"} title="Minimap (flat graphs)" onClick={() => { localStorage.setItem("brimtail.graph.minimap", showMap ? "0" : "1"); setShowMap(!showMap); }}><MapIcon size={15} /></Button>
        <Button size="icon" variant="ghost" title="Fullscreen" onClick={() => (document.fullscreenElement ? document.exitFullscreen() : wrap.current?.requestFullscreen())}><Expand size={15} /></Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-4 py-1.5">
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Graph style">
          {STYLES.map((s) => (
            <button
              key={s.id}
              role="radio"
              aria-checked={g.style === s.id}
              title={s.hint}
              onClick={() => changeG({ style: s.id })}
              className={cn("rounded-full border px-3 py-1 text-xs transition-colors", g.style === s.id ? "border-accent bg-accent/20 font-medium text-fg" : "border-line text-muted hover:text-fg")}
            >
              {s.label}
            </button>
          ))}
        </div>
        <span className="mx-1 h-5 w-px bg-line" />
        <Button size="sm" variant={threeD ? "default" : "ghost"} disabled={mode === "timeline"} onClick={() => changeG({ three_d: !g.three_d })} title={mode === "timeline" ? "The Timeline is always flat" : threeD ? "Back to flat" : "3D: drag to turn it, scroll to fly in and out, click a dot to fly to it"}>
          <Box size={13} /> {threeD ? "3D is on" : "3D"}
        </Button>
        <Button size="sm" variant={showLook ? "default" : "ghost"} onClick={() => setShowLook(!showLook)}><SlidersHorizontal size={13} /> Look</Button>
        <Button size="sm" variant={showFilters ? "default" : "ghost"} onClick={() => setShowFilters(!showFilters)}>
          Filters{(agent ? 1 : 0) + (session ? 1 : 0) + (since ? 1 : 0) + (types.size < GRAPH_NODE_TYPES.length ? 1 : 0) > 0 && " (on)"}
        </Button>
        <Button size="sm" variant={caption ? "danger" : "primary"} disabled={!data} onClick={() => (caption ? handle.current?.stopTest() : test())} title="Plays every animation of this graph, one after the other">
          {caption ? <><Square size={12} /> Stop test</> : <><Sparkles size={13} /> Test animations</>}
        </Button>
        <span className="min-w-0 flex-1 truncate text-right text-[11px] text-muted" title={MODE_HELP[mode]}>{MODE_HELP[mode]}</span>
      </div>

      {showFilters && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-4 py-1.5">
          <Select className="w-32" value={agent} onChange={(e) => setAgent(e.target.value)}>
            <option value="">All agents</option><option value="codex">Codex</option><option value="claude">Claude</option><option value="user">You</option>
          </Select>
          <Select className="w-40" value={session} onChange={(e) => setSession(e.target.value)}>
            <option value="">All sessions</option>
            {sessions.map((s) => <option key={s.id} value={s.session_id ?? ""}>{s.label}</option>)}
          </Select>
          <Input type="date" className="w-36" value={since} onChange={(e) => setSince(e.target.value)} title="Only show items made since" />
          {GRAPH_NODE_TYPES.map((t) => (
            <button key={t} onClick={() => setTypes((cur) => { const n = new Set(cur); n.has(t) ? n.delete(t) : n.add(t); return n; })} className={cn("rounded px-2 py-0.5 text-[11px] transition-colors", types.has(t) ? "bg-hover text-fg" : "text-muted/60 line-through")}>
              {label(t)}
            </button>
          ))}
        </div>
      )}

      {mode === "timeline" && days.length > 0 && <Calendar days={days} onDay={(d) => { setPlaying(false); const end = new Date(`${d}T23:59:59`).getTime(); setUntil(timeRange && end >= timeRange.hi ? null : end); }} />}

      <div className="relative min-h-0 flex-1 overflow-hidden bg-[#120a2a]">
        {viewProps && (threeD ? (
          <ErrorBoundary key={project.id} onFail={() => { toast("This PC couldn't start the 3D graph, so it's flat again.", "error"); changeG({ three_d: false }); }}>
            <Suspense fallback={<div className="grid h-full place-items-center text-xs text-white/60">Loading 3D…</div>}>
              <SpaceGraph key={`3d-${project.id}`} {...viewProps} />
            </Suspense>
          </ErrorBoundary>
        ) : flat)}
        {empty && !rpcData.loading && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <div className="rounded-lg bg-panel/85"><Empty title="The graph is empty">Dots come only from real data: memories, tasks, sessions, messages and handoffs in this project. Add some and they'll appear here.</Empty></div>
          </div>
        )}
        {mode === "focus" && !focused && !empty && (
          <div className="pointer-events-none absolute left-1/2 top-4 -translate-x-1/2 rounded-full border border-accent/50 bg-panel/95 px-4 py-1.5 text-xs shadow-lg">
            Click any dot to put it in the middle and see what's linked to it.
          </div>
        )}
        {mode !== "timeline" && (
          <div className="pointer-events-none absolute bottom-3 left-3 rounded-md border border-white/10 bg-black/40 px-2.5 py-2">
            {legend.map(([l, c]) => (
              <div key={l} className="flex items-center gap-1.5 text-[11px] text-white/70"><span className="h-2 w-2 rounded-full" style={{ background: c }} />{l}</div>
            ))}
          </div>
        )}
        <div className="pointer-events-none absolute bottom-3 right-3 text-[11px] text-white/60">{data?.nodes.length ?? 0} items · {data?.edges.length ?? 0} links</div>
        {caption && (
          <div className="absolute bottom-6 left-1/2 flex -translate-x-1/2 items-center gap-3 rounded-full border border-accent/60 bg-panel/95 px-4 py-2 text-[13px] shadow-xl" role="status">
            <Sparkles size={14} className="text-accent" />
            <span className="font-medium">{caption.label}</span>
            <span className="text-xs tabular-nums text-muted">{caption.step} of {caption.of}</span>
            <button className="text-muted hover:text-fg" title="Stop the test" onClick={() => handle.current?.stopTest()}><X size={14} /></button>
          </div>
        )}
        {(pathFrom || path) && (
          <div className="absolute left-1/2 top-3 flex max-w-[70%] -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-panel/95 px-3 py-1.5 text-xs shadow-lg">
            <Route size={13} className="shrink-0 text-yellow-400" />
            {pathFrom ? (
              <span>Path from <b>{pathFrom.label}</b>: now click another dot and choose "Path to here".</span>
            ) : (
              <span className="truncate">{path!.map((n) => n.label).join(" → ")} <span className="text-muted">({path!.length - 1} link{path!.length === 2 ? "" : "s"})</span></span>
            )}
            <button className="shrink-0 text-muted hover:text-fg" onClick={() => { setPathFrom(null); setPath(null); }} title="Clear the path"><X size={13} /></button>
          </div>
        )}
        {(data?.hidden_count ?? 0) > 0 && (
          <button className={cn("absolute right-3 rounded-md border border-line bg-panel/90 px-2.5 py-1 text-[11px] text-muted hover:text-fg", showMap && !threeD && mode !== "timeline" && !empty ? "bottom-[172px]" : "bottom-8")} onClick={() => rpc("graph.unhide_all", { project_id: project.id })} title="Bring back everything you hid from the graph">
            {data!.hidden_count} hidden · Show all
          </button>
        )}
        {showLook && <LookPanel g={g} change={changeG} keyLinks={keyLinks} setKeyLinks={(v) => { setKeyLinks(v); localStorage.setItem("brimtail.graph.keyLinks", v ? "1" : "0"); }} onClose={() => setShowLook(false)} />}
        {selected && (
          <Inspector
            node={byId.get(selected.id) ?? selected}
            linked={[...(near.get(selected.id) ?? [])].map((id) => byId.get(id)!).filter(Boolean)}
            onPick={(n) => { onPick(n); handle.current?.flyTo(n.id); }}
            onClose={() => setSelected(null)}
            onFocus={() => { setMode("focus"); setFocus(selected.id); setPlaying(false); }}
            onOpen={() => go(OPENS[selected.ref.kind] ?? "overview", ["memory", "task", "message", "conversation"].includes(selected.ref.kind) ? selected.ref.id : undefined)}
            onGone={() => setSelected(null)}
            pathFrom={pathFrom}
            onPathFrom={() => { setPath(null); setPathFrom(selected); }}
            onPathTo={() => findPath(selected)}
          />
        )}
      </div>
    </div>
  );
}

/** Looks: animations, colours, quality, sizes. */
function LookPanel({ g, change, keyLinks, setKeyLinks, onClose }: { g: GraphSettings; change: (p: Partial<GraphSettings>) => void; keyLinks: boolean; setKeyLinks: (v: boolean) => void; onClose: () => void }) {
  const row = "flex items-center justify-between gap-3 text-xs";
  return (
    <div className="fade-in absolute left-3 top-3 z-10 w-72 space-y-2.5 rounded-lg border border-line bg-panel p-3 shadow-xl">
      <div className="flex items-center justify-between"><span className="font-semibold">Look</span><Button size="icon" variant="ghost" onClick={onClose} aria-label="Close"><X size={14} /></Button></div>
      <div className={row}>Animations
        <Select className="h-7 w-36" value={g.motion} onChange={(e) => change({ motion: e.target.value as Motion })}><option value="off">Off</option><option value="calm">Calm</option><option value="full">Full</option></Select>
      </div>
      <div className={row}>Background colors
        <Select className="h-7 w-36" value={g.tint} onChange={(e) => change({ tint: e.target.value as Tint })}>{TINTS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}</Select>
      </div>
      <div className={row}><span title="Low is easiest on the PC">Quality</span>
        <Select className="h-7 w-36" value={g.quality} onChange={(e) => change({ quality: e.target.value as Quality })}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></Select>
      </div>
      {g.style === "logo" && <label className={row}>Logo brightness <input type="range" className="w-36" min={5} max={100} value={g.logo_brightness} onChange={(e) => change({ logo_brightness: Number(e.target.value) })} /></label>}
      <label className={row}>Dot size <input type="range" className="w-36" min={2} max={14} value={g.node_size} onChange={(e) => change({ node_size: Number(e.target.value) })} /></label>
      {g.style === "clean" && <label className={row} title="How strongly linked dots pull together">Link pull <input type="range" className="w-36" min={0} max={3} step={0.25} value={g.link_strength} onChange={(e) => change({ link_strength: Number(e.target.value) })} /></label>}
      <div className="flex flex-col items-start gap-2">
      <Toggle checked={g.show_labels} onChange={(v) => change({ show_labels: v })} label={<span className="text-xs">Names</span>} />
      <Toggle checked={keyLinks} onChange={setKeyLinks} label={<span className="text-xs" title="Hides the links that connect to almost everything until you point at a dot">Key links only</span>} />
      </div>
    </div>
  );
}

/** How much happened each day (half a year); the colour is what there was most of. */
function Calendar({ days, onDay }: { days: ReturnType<typeof activityDays>; onDay: (day: string) => void }) {
  const max = Math.max(1, ...days.map((d) => d.count));
  const nice = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return (
    <div className="flex items-center gap-4 overflow-x-auto border-b border-line px-4 py-2">
      <div className="grid shrink-0 grid-flow-col grid-rows-7 gap-[3px]">
        {days.map((d) => (
          <button
            key={d.day}
            disabled={!d.count}
            onClick={() => onDay(d.day)}
            title={d.count ? `${nice(d.day)}: ${d.count} new, mostly ${d.top!.toLowerCase()}` : `${nice(d.day)}: nothing`}
            aria-label={`${nice(d.day)}: ${d.count} new`}
            className={cn("h-[9px] w-[14px] rounded-[2px]", !d.count && "bg-hover/60")}
            style={d.count ? { background: d.color!, opacity: 0.35 + 0.65 * Math.sqrt(d.count / max) } : undefined}
          />
        ))}
      </div>
      <p className="max-w-60 text-[11px] text-muted">New things per day, last 26 weeks. The color is what there was most of. Click a day to see the project as it was then.</p>
    </div>
  );
}

/** Which graph items can be permanently deleted from here, and how. */
const DELETABLE: Record<string, { method: string; what: string }> = {
  memory: { method: "memories.delete", what: "this memory and its history" },
  task: { method: "tasks.delete", what: "this task and its history" },
  message: { method: "messages.delete", what: "this message" },
  handoff: { method: "handoffs.delete", what: "this handoff" },
  checkpoint: { method: "checkpoints.delete", what: "this checkpoint" },
};

function Inspector({ node, linked, onPick, onClose, onFocus, onOpen, onGone, pathFrom, onPathFrom, onPathTo }: { node: GraphNode; linked: GraphNode[]; onPick: (n: GraphNode) => void; onClose: () => void; onFocus: () => void; onOpen: () => void; onGone: () => void; pathFrom: GraphNode | null; onPathFrom: () => void; onPathTo: () => void }) {
  const { project, toast } = useApp();
  const del = DELETABLE[node.ref.kind];
  const hide = () =>
    rpc("graph.hide", { project_id: project!.id, node_id: node.id })
      .then(() => {
        toast("Hidden from the graph. Use \"Show all\" to bring it back.");
        onGone();
      })
      .catch((e) => toast(e.message, "error"));
  const remove = async () =>
    del &&
    (await ask(`Permanently delete ${del.what}? This removes it from the whole project, not just the graph. It can't be undone.`)) &&
    rpc(del.method, { project_id: project!.id, id: node.ref.id })
      .then(() => {
        toast("Deleted", "success");
        onGone();
      })
      .catch((e) => toast(e.message, "error"));
  const mem = useRpc<any>(node.ref.kind === "memory" ? "memories.get" : null, { project_id: project!.id, id: node.ref.id });
  const task = useRpc<any>(node.ref.kind === "task" ? "tasks.get" : null, { project_id: project!.id, id: node.ref.id });
  return (
    <div className="fade-in absolute right-3 top-3 z-10 w-80 rounded-lg border border-line bg-panel shadow-xl">
      <div className="flex items-center gap-2 border-b border-line px-3 h-10">
        <span className="h-2.5 w-2.5 rounded-full" style={{ background: node.color }} />
        <span className="flex-1 truncate font-semibold">{label(node.type)}</span>
        <Button size="icon" variant="ghost" onClick={onClose}><X size={14} /></Button>
      </div>
      <div className="max-h-[55vh] space-y-2 overflow-auto p-3">
        <div className="font-medium">{mem.data?.memory.title ?? task.data?.task.title ?? node.label}</div>
        <div className="flex flex-wrap gap-1">
          {node.agent && <Badge tone={agentTone(node.agent)}>{node.agent}</Badge>}
          {Object.entries(node.meta).filter(([k, v]) => k !== "working" && k !== "path" && v !== false && v !== null).map(([k, v]) => <Badge key={k}>{k}: {String(v)}</Badge>)}
        </div>
        {node.created_at && <div className="text-[11px] text-muted">Created {fmtTime(node.created_at)}</div>}
        {mem.data && <p className="prose-pre max-h-48 overflow-auto text-xs text-fg/80">{mem.data.memory.content}</p>}
        {task.data && (
          <div className="space-y-1 text-xs">
            <p className="text-fg/80">{task.data.task.description}</p>
            {task.data.task.acceptance_criteria.map((c: any, i: number) => <div key={i} className={cn(c.done && "text-muted line-through")}>• {c.text}</div>)}
          </div>
        )}
        {linked.length > 0 && (
          <div>
            <div className="mb-0.5 text-[11px] text-muted">Linked to {linked.length} thing{linked.length === 1 ? "" : "s"}</div>
            <div className="max-h-32 overflow-auto">
              {linked.slice(0, 40).map((n) => (
                <button key={n.id} onClick={() => onPick(n)} className="flex w-full items-center gap-1.5 truncate rounded px-1 py-0.5 text-left text-xs hover:bg-hover" title={`${label(n.type)}: ${n.label}`}>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: n.color }} /><span className="truncate">{n.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button size="sm" onClick={onFocus}><Crosshair size={12} /> Focus</Button>
          <Button size="sm" variant="ghost" onClick={onOpen}>Open</Button>
          {pathFrom && pathFrom.id !== node.id ? (
            <Button size="sm" variant="primary" onClick={onPathTo} title={`Highlight the shortest chain of links from "${pathFrom.label}" to here`}><Route size={12} /> Path to here</Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={onPathFrom} title="Start a path here, then pick another node"><Route size={12} /> Path from here</Button>
          )}
        </div>
        {node.type !== "project" && (
          <div className="flex flex-wrap gap-2 border-t border-line pt-2">
            <Button size="sm" variant="ghost" onClick={hide} title="Remove the dot from the map only; the data stays">
              <EyeOff size={12} /> Hide from graph
            </Button>
            {del && (
              <Button size="sm" variant="ghost" className="text-red-400" onClick={remove} title="Delete the real item from the project">
                <Trash2 size={12} /> Delete
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
