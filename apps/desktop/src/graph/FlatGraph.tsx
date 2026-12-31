// The flat graph: sharp dots and links drawn by Sigma, with the living background behind them and
// the animations in front. Every style and view uses this one; only where the dots go differs.
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import Graph from "graphology";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import FA2Layout from "graphology-layout-forceatlas2/worker";
import type { GraphNode } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { Backdrop } from "./backdrop";
import type { Env, Spot } from "./effects";
import { arrange, hash } from "./layouts";
import { mix, paletteOf, sizeOf } from "./look";
import { raccoon } from "./sky";
import { FPS, type GraphViewProps, NAMED, drawNames, linkShown, onPath, pathKeys, seconds, tag, testDots, useDirector } from "./stage";

const APPEAR_MS = 550; // how long a dot takes to grow in
const NAMES_BELOW = 0.55; // names and link names only show once you've zoomed in this far (or on hover)
const MOVE_MS = 850; // dots gliding from one arrangement to the next
const DIM = "#3a3358";
const easeOutBack = (t: number) => 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);
const glide = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
type XY = { x: number; y: number };

export default function FlatGraph(props: GraphViewProps) {
  const { data, projectId, view, g, showMap, onPick, handle } = props;
  const box = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLCanvasElement>(null);
  const front = useRef<HTMLCanvasElement>(null);
  const minimap = useRef<HTMLCanvasElement>(null);
  const sigma = useRef<Sigma | null>(null);
  const graph = useRef<Graph | null>(null);
  const director = useDirector(props);
  const backdrop = useMemo(() => new Backdrop(director), [director]);

  const layout = useMemo(() => arrange(view, data, false), [data, view.mode, view.style, view.clusterBy, view.focus, view.depth, view.mode === "focus" ? view.visible : null]);
  /** The Clean map can be rearranged by hand; every other arrangement is worked out. */
  const free = !layout;
  const now = useRef({ view, g, layout, free, showMap, onPick, projectId, path: pathKeys(view.path) });
  now.current = { view, g, layout, free, showMap, onPick, projectId, path: pathKeys(view.path) };

  const hover = useRef<{ id: string; near: Set<string> } | null>(null);
  const dragging = useRef<string | null>(null);
  const cleanPos = useRef(new Map<string, XY>());
  const pinned = useRef(new Set<string>());
  const appear = useRef(new Map<string, number>());
  const raf = useRef({ grow: 0, move: 0 });
  const fa2 = useRef<{ run: FA2Layout; stop: ReturnType<typeof setTimeout> } | null>(null);
  const paint = useRef<() => void>(() => {});

  /** The most linked things: they keep their name on the Clean map. */
  const hubs = useRef(new Set<string>());
  hubs.current = useMemo(() => {
    const n = new Map<string, number>();
    for (const e of data.edges) for (const id of [e.source, e.target]) n.set(id, (n.get(id) ?? 0) + 1);
    return new Set(data.nodes.filter((x) => ["task", "decision", "bug", "memory"].includes(x.type)).sort((a, b) => (n.get(b.id) ?? 0) - (n.get(a.id) ?? 0)).slice(0, 8).map((x) => x.id));
  }, [data]);
  /** Zoomed out on a style, links are part of the background instead of solid lines. */
  const threads = () => !now.current.free && now.current.view.mode === "global" && (sigma.current?.getCamera().ratio ?? 1) > NAMES_BELOW;

  const refresh = () => sigma.current?.refresh({ skipIndexation: true });
  const shown = (id: string) => now.current.view.visible.has(id) && (!now.current.layout || now.current.layout.pos.has(id));

  // ---------------- Clean: places come from the links, are saved, and can be changed by hand ----------------
  const saveClean = useCallback(() => {
    const gr = graph.current;
    if (!gr || !now.current.free) return;
    const out: { node_id: string; x: number; y: number }[] = [];
    gr.forEachNode((id, a) => (cleanPos.current.set(id, { x: a.x, y: a.y }), out.push({ node_id: id, x: a.x, y: a.y })));
    rpc("graph.save_layout", { project_id: now.current.projectId, positions: out }).catch(() => {});
  }, []);
  const stopForces = useCallback((save = true) => {
    if (!fa2.current) return;
    clearTimeout(fa2.current.stop);
    fa2.current.run.kill();
    fa2.current = null;
    if (save) saveClean();
  }, [saveClean]);
  const fitClean = () => {
    const r = sigma.current;
    if (!r) return;
    r.setCustomBBox(null);
    r.refresh();
    r.setCustomBBox(r.getBBox()); // later changes never rescale the whole view
  };
  const runForces = useCallback((animated: boolean, hold = new Set<string>()) => {
    const gr = graph.current;
    if (!gr || gr.order < 2) return;
    stopForces(false);
    const strength = now.current.g.link_strength;
    gr.forEachNode((id) => gr.setNodeAttribute(id, "fixed", pinned.current.has(id) || hold.has(id)));
    // linLog groups related things into clusters instead of one big star, and hubs get pushed outward.
    const settings = { ...forceAtlas2.inferSettings(gr), linLogMode: true, outboundAttractionDistribution: true, scalingRatio: 6, gravity: 0.4, edgeWeightInfluence: strength, slowDown: 10 };
    const free = () => gr.forEachNode((id) => gr.setNodeAttribute(id, "fixed", pinned.current.has(id)));
    if (!animated) {
      forceAtlas2.assign(gr, { iterations: 300, settings, getEdgeWeight: () => strength });
      free();
      saveClean();
      return;
    }
    const run = new FA2Layout(gr, { settings, getEdgeWeight: () => strength });
    run.start();
    fa2.current = { run, stop: setTimeout(() => { stopForces(); free(); if (!hold.size) fitClean(); }, 3000) };
  }, [saveClean, stopForces]);

  /** Puts dots at their places; they glide there when the graph is already on screen. */
  const place = useCallback((moving: boolean) => {
    const gr = graph.current, r = sigma.current;
    if (!gr || !r) return;
    cancelAnimationFrame(raf.current.move);
    stopForces(false);
    const { layout, free, g } = now.current;
    r.setSetting("maxCameraRatio", free ? 80 : 4);
    let target: Map<string, XY>;
    if (layout) {
      target = layout.pos;
      const b = layout.box, cx = b.cx ?? 0, cy = b.cy ?? 0;
      r.setCustomBBox({ x: [cx - b.x, cx + b.x], y: [cy - b.y, cy + b.y] });
    } else {
      const fresh = new Set<string>();
      gr.forEachNode((id) => { if (!cleanPos.current.has(id)) fresh.add(id); });
      // New dots start next to something they're linked to, so they don't fly in from the middle.
      const all = fresh.size === gr.order;
      gr.forEachNode((id) => {
        const p = cleanPos.current.get(id) ?? (() => {
          const near = gr.neighbors(id).find((n) => !fresh.has(n)), at = near ? cleanPos.current.get(near)! : { x: 0, y: 0 }, far = all ? 10 : 2;
          return { x: at.x + (hash(id, 1) - 0.5) * far, y: at.y + (hash(id, 2) - 0.5) * far };
        })();
        gr.mergeNodeAttributes(id, p);
      });
      if (all) runForces(false);
      fitClean();
      if (!all && fresh.size) runForces(g.motion !== "off", new Set(gr.nodes().filter((n) => !fresh.has(n))));
      return;
    }
    if (!moving || g.motion === "off") {
      gr.forEachNode((id) => { const p = target.get(id); if (p) gr.mergeNodeAttributes(id, { x: p.x, y: p.y }); });
      r.refresh();
      return;
    }
    const from = new Map<string, XY>();
    gr.forEachNode((id, a) => from.set(id, { x: a.x, y: a.y }));
    const t0 = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / MOVE_MS), k = glide(t);
      gr.updateEachNodeAttributes((id, a) => {
        const p = target.get(id), f = from.get(id);
        return p && f ? { ...a, x: f.x + (p.x - f.x) * k, y: f.y + (p.y - f.y) * k } : a;
      }, { attributes: ["x", "y"] });
      if (t < 1) raf.current.move = requestAnimationFrame(step);
    };
    step();
  }, [runForces, stopForces]);

  const grow = () => {
    cancelAnimationFrame(raf.current.grow);
    const step = () => {
      const t = performance.now();
      let more = false;
      for (const at of appear.current.values()) if (t - at < APPEAR_MS) { more = true; break; }
      if (!more) appear.current.clear();
      refresh();
      if (more) raf.current.grow = requestAnimationFrame(step);
    };
    raf.current.grow = requestAnimationFrame(step);
  };

  // ---------------- The renderer: made once; data and settings change it in place ----------------
  useEffect(() => {
    const el = box.current!;
    const far = () => (sigma.current?.getCamera().ratio ?? 1) > NAMES_BELOW;
    const r = new Sigma(new Graph({ multi: true, type: "directed" }), el, {
      renderEdgeLabels: true,
      allowInvalidContainer: true, // a zero-height moment (minimised window) must not crash the page
      labelColor: { color: "#ece8ff" },
      labelFont: `"Inter Variable", system-ui, sans-serif`,
      defaultDrawNodeHover: (c, d) => {
        c.beginPath(); c.arc(d.x, d.y, d.size + 3, 0, 7); c.fillStyle = "rgba(255,255,255,.28)"; c.fill();
        if (d.label) tag(c, d.label, d.x + d.size + 6, d.y, { align: "left", size: 12, strong: true, color: "#ffffff" });
      },
      edgeLabelColor: { color: "#b9afe0" },
      labelSize: 12,
      edgeLabelSize: 10,
      labelRenderedSizeThreshold: 3,
      labelDensity: 0.6,
      labelGridCellSize: 120,
      defaultEdgeType: "line",
      zIndex: true,
      stagePadding: 24,
      minCameraRatio: 0.03,
      nodeReducer: (id, a) => {
        const { view: v, g, layout, free } = now.current, n: GraphNode = a.raw;
        if (!shown(id)) return { ...a, hidden: true };
        const res: any = { ...a, size: sizeOf(n, g.node_size, !free && v.mode !== "focus"), color: layout?.colors?.get(id) ?? a.color, zIndex: 1 };
        if (id === v.focus && v.mode === "focus") res.size *= 1.7;
        const at = appear.current.get(id);
        if (at !== undefined) {
          const t = (performance.now() - at) / APPEAR_MS;
          if (t <= 0) return { ...res, hidden: true };
          if (t < 1) res.size *= Math.max(0.05, easeOutBack(t));
        }
        const hit = !!v.match?.has(id), near = !!hover.current?.near.has(id), onP = !!v.path?.includes(id);
        // Names stay away until you zoom in, point at something or look it up, so the picture shows.
        const quiet = v.mode === "timeline" ? n.type !== "project" : v.mode === "cluster" ? far() : v.mode === "focus" && v.focus ? false : far() && !NAMED.has(n.type) && !(free && hubs.current.has(id));
        if (!g.show_labels || (quiet && !near && !hit && v.selected !== id && !onP)) res.label = "";
        if (v.match && !hit) (res.color = DIM), (res.label = "");
        if (hover.current ? !near : v.path && !onP) (res.color = DIM), (res.label = ""), (res.zIndex = 0);
        if (hit || v.selected === id || dragging.current === id || (onP && !hover.current)) res.highlighted = true;
        return res;
      },
      edgeReducer: (id, a) => {
        const gr = graph.current;
        if (!gr?.hasEdge(id)) return a;
        const { view: v, g, path, free } = now.current, [s, t] = gr.extremities(id), e = { source: s, target: t };
        if (!shown(s) || !shown(t)) return { ...a, hidden: true };
        for (const x of [s, t]) { const at = appear.current.get(x); if (at !== undefined && (performance.now() - at) / APPEAR_MS < 0.6) return { ...a, hidden: true }; }
        const mine = !!hover.current && (s === hover.current.id || t === hover.current.id), way = onPath(path, e);
        if (!mine && !way && !linkShown(e, (x) => gr.getNodeAttribute(x, "raw").type, v)) return { ...a, hidden: true };
        const named = g.show_labels && !far() ? a.label : "";
        if (mine) return { ...a, color: "#c9b8ff", size: 1.8, zIndex: 2, type: "arrow", label: g.show_labels ? a.label : "" };
        if (way) return { ...a, color: "#facc15", size: 2.6, zIndex: 2, type: "arrow", label: named };
        if (hover.current || path) return free ? { ...a, color: "#2b2447", label: "" } : { ...a, hidden: true };
        if (threads()) return { ...a, hidden: true }; // drawn as threads of light behind the dots
        const p = paletteOf(v.style, g.tint);
        return { ...a, label: named, type: free ? "arrow" : "line", size: free ? 1 : 0.8, color: free ? mix(p.line, p.top, 0.45) : mix(gr.getNodeAttribute(s, "color"), p.bottom, 0.55) };
      },
    });
    sigma.current = r;
    if (import.meta.env.DEV) (window as any).__brimtailGraph = { sigma: r, director }; // test hook in dev only

    // Wheel handling is ours (Sigma's overlapping zoom animations made fast scrolling shake): pinch zooms
    // smoothly, a mouse wheel zooms in steps, a two-finger touchpad slide pans.
    let pending: { zoom: number; dx: number; dy: number; at: XY } | null = null;
    const flush = () => {
      const p = pending;
      pending = null;
      if (!p) return;
      let st = r.getCamera().getState();
      if (p.zoom !== 1) st = { ...st, ...r.getViewportZoomedState(p.at, Math.min(now.current.free ? 80 : 4, Math.max(0.03, st.ratio * p.zoom))) };
      if (p.dx || p.dy) {
        const a = r.viewportToFramedGraph({ x: 0, y: 0 }), b = r.viewportToFramedGraph({ x: p.dx, y: p.dy });
        st = { ...st, x: st.x + (b.x - a.x), y: st.y + (b.y - a.y) };
      }
      r.getCamera().setState(st);
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const b = el.getBoundingClientRect(), px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? b.height : 1, dx = e.deltaX * px, dy = e.deltaY * px;
      const at = { x: e.clientX - b.left, y: e.clientY - b.top }, p = (pending ??= { zoom: 1, dx: 0, dy: 0, at });
      p.at = at;
      if (e.ctrlKey) p.zoom *= Math.exp(dy * 0.01);
      else if (dx === 0 && Math.abs(dy) >= 15) p.zoom *= dy > 0 ? 1.15 : 1 / 1.15;
      else (p.dx += dx), (p.dy += dy);
      requestAnimationFrame(flush);
    };
    el.addEventListener("wheel", onWheel, { capture: true, passive: false });
    let wasFar = far();
    r.getCamera().on("updated", () => { if (far() !== wasFar) (wasFar = far()), refresh(); });

    r.on("enterNode", ({ node }) => { hover.current = { id: node, near: new Set([node, ...graph.current!.neighbors(node)]) }; el.style.cursor = "pointer"; refresh(); });
    r.on("leaveNode", () => { hover.current = null; el.style.cursor = ""; refresh(); });
    r.on("clickNode", ({ node }) => now.current.onPick(graph.current?.getNodeAttribute(node, "raw") ?? null));
    r.on("clickStage", () => now.current.onPick(null));
    // Drag a dot (Clean only): it stays exactly where you drop it, and that's saved.
    r.on("downNode", ({ node }) => {
      if (!now.current.free) return;
      stopForces();
      dragging.current = node;
      r.getCamera().disable();
    });
    r.getMouseCaptor().on("mousemovebody", (e) => {
      if (!dragging.current) return;
      const p = r.viewportToGraph(e);
      graph.current?.mergeNodeAttributes(dragging.current, p);
      cleanPos.current.set(dragging.current, p);
      e.preventSigmaDefault();
      e.original.preventDefault();
      e.original.stopPropagation();
    });
    const drop = () => {
      const id = dragging.current;
      if (!id) return;
      dragging.current = null;
      r.getCamera().enable();
      pinned.current.add(id);
      const a = cleanPos.current.get(id);
      if (a) rpc("graph.save_layout", { project_id: now.current.projectId, positions: [{ node_id: id, ...a }] }).catch(() => {});
      refresh();
    };
    r.getMouseCaptor().on("mouseup", drop);
    r.getMouseCaptor().on("mouseleave", drop);

    // The living parts: one loop that repaints the background and the front layer, no faster than needed.
    let last = 0, loop = 0, stale = true;
    r.on("afterRender", () => { stale = true; paint.current(); });
    const tick = () => {
      loop = requestAnimationFrame(tick);
      const t = performance.now(), { g } = now.current, alive = director.tick(t / 1000, g.motion);
      if (!stale && !alive && !director.testing && g.motion === "off") return;
      if (t - last < 1000 / FPS[g.quality] - 4) return;
      paint.current();
    };
    paint.current = () => {
      last = performance.now();
      stale = false;
      draw(r);
    };
    raccoon().whenReady(() => (stale = true));
    loop = requestAnimationFrame(tick);
    const size = new ResizeObserver(() => (stale = true));
    size.observe(el);
    return () => {
      cancelAnimationFrame(loop);
      cancelAnimationFrame(raf.current.grow);
      cancelAnimationFrame(raf.current.move);
      size.disconnect();
      el.removeEventListener("wheel", onWheel, { capture: true });
      stopForces(false);
      r.kill();
      sigma.current = null;
      graph.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** One frame of the background, the names and the animations. */
  function draw(r: Sigma) {
    const b = back.current, f = front.current, gr = graph.current;
    if (!b || !f || !gr) return;
    const { view, g, layout, showMap } = now.current, { width: w, height: h } = r.getDimensions();
    if (w < 2 || h < 2) return;
    const dpr = window.devicePixelRatio || 1, kb = g.quality === "low" ? 0.7 : g.quality === "medium" ? Math.min(1, dpr) : Math.min(2, dpr), kf = Math.min(2, dpr);
    for (const [c, k] of [[b, kb], [f, kf]] as const) {
      const W = Math.round(w * k), H = Math.round(h * k);
      if (c.width !== W || c.height !== H) (c.width = W), (c.height = H);
    }
    const o = r.graphToViewport({ x: 0, y: 0 }), ux = r.graphToViewport({ x: 100, y: 0 });
    const spots = new Map<string, Spot | null>();
    const at = (id: string): Spot | null => {
      const had = spots.get(id);
      if (had !== undefined) return had;
      const d = gr.hasNode(id) ? r.getNodeDisplayData(id) : undefined;
      const s = d && !d.hidden ? { ...r.framedGraphToViewport(d), r: r.scaleSize(d.size), color: d.color } : null;
      spots.set(id, s);
      return s;
    };
    const unit = Math.hypot(ux.x - o.x, ux.y - o.y) / 100, ids: string[] = [], halo: { x: number; y: number; r: number; color: string; phase: number }[] = [];
    gr.forEachNode((id) => {
      const s = at(id);
      if (!s) return;
      ids.push(id);
      if (s.color !== DIM && s.x > -40 && s.y > -40 && s.x < w + 40 && s.y < h + 40) halo.push({ ...s, phase: hash(id) * 6.28 });
    });
    const links = new Map<string, number[]>();
    if (threads() && !hover.current && !now.current.path)
      gr.forEachEdge((_, __, s, t, sa, ta) => {
        if (!linkShown({ source: s, target: t }, (x) => (x === s ? sa : ta).raw.type, view)) return;
        const a = at(s), b = at(t);
        if (!a || !b || a.color === DIM || b.color === DIM) return;
        const l = links.get(a.color);
        if (l) l.push(a.x, a.y, b.x, b.y);
        else links.set(a.color, [a.x, a.y, b.x, b.y]);
      });
    const env: Env = {
      w, h, t: seconds(), palette: paletteOf(view.style, g.tint), cx: layout ? o.x : w / 2, cy: layout ? o.y : h / 2, unit,
      squash: view.mode !== "global" ? 1 : view.style === "blackhole" ? 0.58 : view.style === "solar" ? 0.7 : view.style === "galaxy" ? 0.8 : 1,
      at, ids, world: (x, y) => r.graphToViewport({ x, y }), links: (id) => (gr.hasNode(id) ? gr.neighbors(id) : []),
      rings: layout?.rings ?? [], groups: (layout?.groups ?? []).map((q) => ({ ...r.graphToViewport(q), r: q.r * unit, color: q.color })), focus: view.mode === "focus" ? view.focus : null,
    };
    const cb = b.getContext("2d")!, cf = f.getContext("2d")!;
    cb.setTransform(kb, 0, 0, kb, 0, 0);
    backdrop.draw(cb, env, { mode: view.mode, art: view.mode === "global" || (view.mode === "focus" && !view.focus), look: g, palette: env.palette, layout: layout ?? { pos: new Map(), box: { x: 1, y: 1 }, groups: [], rings: [], lanes: [], ticks: [], colors: null } }, env.t, halo, links);
    cf.setTransform(kf, 0, 0, kf, 0, 0);
    cf.clearRect(0, 0, w, h);
    drawNames(cf, env, layout, view, g.show_labels);
    director.draw(cf, env, env.t, "front");
    if (showMap) drawMap(r, gr);
  }

  // ---------------- Minimap ----------------
  const mapXf = useRef<{ minX: number; maxY: number; scale: number; ox: number; oy: number } | null>(null);
  function drawMap(r: Sigma, gr: Graph) {
    const c = minimap.current, x = c?.getContext("2d");
    if (!c || !x) return;
    const W = c.width, H = c.height, pts: { x: number; y: number; color: string }[] = [];
    x.clearRect(0, 0, W, H);
    gr.forEachNode((id) => { const d = r.getNodeDisplayData(id); if (d && !d.hidden) pts.push(d); });
    if (!pts.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) (minX = Math.min(minX, p.x)), (maxX = Math.max(maxX, p.x)), (minY = Math.min(minY, p.y)), (maxY = Math.max(maxY, p.y));
    const pad = Math.max(maxX - minX, maxY - minY, 0.05) * 0.08;
    minX -= pad; maxX += pad; minY -= pad; maxY += pad;
    const scale = Math.min(W / (maxX - minX), H / (maxY - minY)), ox = (W - (maxX - minX) * scale) / 2, oy = (H - (maxY - minY) * scale) / 2;
    const mx = (v: number) => ox + (v - minX) * scale, my = (v: number) => oy + (maxY - v) * scale;
    mapXf.current = { minX, maxY, scale, ox, oy };
    for (const p of pts) (x.fillStyle = p.color), x.fillRect(mx(p.x) - 1, my(p.y) - 1, 2.5, 2.5);
    const { width, height } = r.getDimensions(), a = r.viewportToFramedGraph({ x: 0, y: 0 }), b = r.viewportToFramedGraph({ x: width, y: height });
    const x1 = Math.max(1, mx(Math.min(a.x, b.x))), x2 = Math.min(W - 1, mx(Math.max(a.x, b.x))), y1 = Math.max(1, my(Math.max(a.y, b.y))), y2 = Math.min(H - 1, my(Math.min(a.y, b.y)));
    x.strokeStyle = "#c9b8ff"; x.lineWidth = 1.5; x.strokeRect(x1, y1, x2 - x1, y2 - y1);
  }
  const mapJump = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const t = mapXf.current, r = sigma.current, c = e.currentTarget, b = c.getBoundingClientRect();
    if (!t || !r) return;
    const px = ((e.clientX - b.left) / b.width) * c.width, py = ((e.clientY - b.top) / b.height) * c.height;
    r.getCamera().setState({ ...r.getCamera().getState(), x: t.minX + (px - t.ox) / t.scale, y: t.maxY - (py - t.oy) / t.scale });
  };

  // ---------------- New data, new arrangement, new filters ----------------
  const lastSig = useRef("");
  const lastLayout = useRef<{ layout: typeof layout } | null>(null);
  useEffect(() => {
    const r = sigma.current;
    if (!r) return;
    const old = graph.current, sig = JSON.stringify([data.nodes.map((n) => [n.id, n.label, n.color]), data.edges.map((e) => e.id)]);
    let changed = false;
    if (sig !== lastSig.current || !old) {
      lastSig.current = sig;
      changed = true;
      if (!old) for (const l of data.layout ?? []) cleanPos.current.set(l.node_id, { x: l.x, y: l.y });
      const gr = new Graph({ multi: true, type: "directed" });
      for (const n of data.nodes) {
        const p = old?.hasNode(n.id) ? old.getNodeAttributes(n.id) : layout?.pos.get(n.id) ?? { x: 0, y: 0 };
        gr.addNode(n.id, { label: n.label, x: p.x, y: p.y, size: 1, color: n.color, raw: n, fixed: pinned.current.has(n.id) });
      }
      for (const e of data.edges) if (gr.hasNode(e.source) && gr.hasNode(e.target)) gr.addEdgeWithKey(e.id, e.source, e.target, { label: e.label, size: 1 });
      hover.current = null;
      graph.current = gr;
      r.setGraph(gr);
      // Opening the graph: dots ripple outward from the middle. Later: only the new ones grow in.
      const t = performance.now();
      if (now.current.g.motion === "off") appear.current.clear();
      else gr.forEachNode((id, a) => { if (!old) appear.current.set(id, t + 60 + Math.min(1, Math.hypot(a.x, a.y) / 110) * 900); else if (!old.hasNode(id)) appear.current.set(id, t); });
      if (appear.current.size) grow();
    } else if (old) data.nodes.forEach((n) => old.hasNode(n.id) && old.setNodeAttribute(n.id, "raw", n));
    if (changed || !lastLayout.current || lastLayout.current.layout !== layout) {
      const first = !lastLayout.current;
      lastLayout.current = { layout };
      place(!first && !!old);
      if (!first && !changed) r.getCamera().animatedReset({ duration: 400 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, layout]);
  useEffect(() => void refresh(), [view, g, showMap]);

  const strength = useRef(g.link_strength);
  useEffect(() => {
    if (strength.current === g.link_strength) return;
    strength.current = g.link_strength;
    const t = setTimeout(() => now.current.free && runForces(now.current.g.motion !== "off"), 500);
    return () => clearTimeout(t);
  }, [g.link_strength, runForces]);

  useImperativeHandle(handle, () => ({
    recenter: () => void sigma.current?.getCamera().animatedReset(),
    flyTo: (id) => {
      const p = sigma.current?.getNodeDisplayData(id);
      if (p) sigma.current!.getCamera().animate({ x: p.x, y: p.y, ratio: 0.38 }, { duration: 500 });
    },
    relayout: () => {
      pinned.current.clear();
      cleanPos.current.clear();
      if (now.current.free) (runForces(now.current.g.motion !== "off"), sigma.current?.getCamera().animatedReset());
      else place(false);
    },
    test: () => {
      sigma.current?.getCamera().animatedReset();
      director.test(seconds() + 0.4, testDots(data.nodes, shown));
    },
    stopTest: () => director.stopTest(),
  }));

  return (
    <>
      <canvas ref={back} className="pointer-events-none absolute inset-0 h-full w-full" />
      <div ref={box} className="absolute inset-0" style={{ touchAction: "none", overscrollBehavior: "contain" }} />
      <canvas ref={front} className="pointer-events-none absolute inset-0 h-full w-full" />
      {showMap && data.nodes.length > 1 && (
        <canvas ref={minimap} width={200} height={130} className="absolute bottom-8 right-3 cursor-pointer rounded-md border border-white/15 bg-black/45" title="Minimap: click or drag to move the view" onMouseDown={mapJump} onMouseMove={(e) => e.buttons === 1 && mapJump(e)} />
      )}
    </>
  );
}
