// What the flat and the 3D graph share: the animations' director, noticing real changes, names drawn
// over the graph, and which links and names show.
import { useEffect, useRef } from "react";
import type { GraphData, GraphEdge, GraphNode } from "@brimtail/shared-types";
import type { GraphHandle, GraphSettings, View } from "./look";
import { NOISY, rgba } from "./look";
import { type Caption, Director, type EffectId, type Env, ambientFx, realEvents } from "./effects";
import type { Layout } from "./layouts";

export interface GraphViewProps {
  data: GraphData & { layout?: { node_id: string; x: number; y: number }[] };
  projectId: string;
  view: View;
  g: GraphSettings;
  showMap: boolean;
  onPick(n: GraphNode | null): void;
  onCaption(c: Caption | null): void;
  handle: React.RefObject<GraphHandle | null>;
}

export const FPS = { low: 24, medium: 40, high: 60 } as const;
export const seconds = () => performance.now() / 1000;

/** The director for this graph: random animations, real events and agents at work. */
export function useDirector({ data, view, g, onCaption }: Pick<GraphViewProps, "data" | "view" | "g" | "onCaption">): Director {
  const ref = useRef<Director | null>(null);
  const d = (ref.current ??= new Director());
  d.onCaption = onCaption;
  useEffect(() => d.setPool(ambientFx(view.mode, view.style, !!view.focus)), [d, view.mode, view.style, !!view.focus]);
  const before = useRef<Map<string, { type: string; status?: string }> | null>(null);
  useEffect(() => {
    if (before.current && g.motion !== "off") realEvents(before.current, data.nodes).forEach((e, i) => d.play(e.id, seconds() + i * 0.5, e.node));
    before.current = new Map(data.nodes.map((n) => [n.id, { type: n.type, status: n.meta.status as string | undefined }]));
  }, [d, data]);
  useEffect(() => {
    d.working = new Set(g.motion === "off" ? [] : data.nodes.filter((n) => n.type === "agent" && n.meta.working).map((n) => n.id));
  }, [d, data, g.motion]);
  useEffect(() => () => d.stopTest(), [d]);
  return d;
}

/** Good dots to show the "real event" animations on when testing: the newest of each kind on screen. */
export function testDots(nodes: GraphNode[], shown: (id: string) => boolean): Partial<Record<EffectId, string>> {
  const newest = (...types: string[]) => nodes.filter((n) => types.includes(n.type) && shown(n.id)).sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))[0]?.id;
  return { memory: newest("memory", "decision", "lesson"), task: newest("task"), working: newest("agent") ?? newest("task"), bug: newest("bug") ?? newest("task") };
}

/** Whether a link is drawn when nothing is hovered. Links to hubs would cover the styles in lines. */
export function linkShown(e: { source: string; target: string }, type: (id: string) => string, v: View): boolean {
  if (v.mode === "timeline" || v.mode === "cluster") return false;
  if (v.mode === "focus" && v.focus) return true;
  if (!v.keyLinksOnly) return true;
  const a = type(e.source), b = type(e.target);
  if (NOISY.has(a as any) || NOISY.has(b as any)) return false;
  return v.style === "clean" || (a !== "project" && b !== "project" && a !== "agent" && b !== "agent");
}
export const pathKeys = (path: string[] | null): Set<string> | null => (path ? new Set(path.slice(1).flatMap((id, i) => [`${path[i]}|${id}`, `${id}|${path[i]}`])) : null);
export const onPath = (keys: Set<string> | null, e: Pick<GraphEdge, "source" | "target">) => !!keys?.has(`${e.source}|${e.target}`);

/** Dots that keep their name when you're zoomed out. */
export const NAMED = new Set(["project", "agent"]);

const FONT = `"Inter Variable", system-ui, sans-serif`;
/** A name in a rounded box. Returns its size, so names can avoid each other. */
export function tag(c: CanvasRenderingContext2D, text: string, x: number, y: number, o: { color?: string; size?: number; align?: "left" | "center"; bold?: boolean; strong?: boolean; dot?: string } = {}) {
  const size = o.size ?? 11, pad = 6, dot = o.dot ? 12 : 0;
  c.font = `${o.bold ? 600 : 500} ${size}px ${FONT}`;
  const w = c.measureText(text).width + pad * 2 + dot, h = size + 8, x0 = o.align === "left" ? x : x - w / 2, y0 = y - h / 2;
  c.fillStyle = o.strong ? "rgba(16,10,34,.92)" : "rgba(16,10,34,.62)";
  c.beginPath(); c.roundRect(x0, y0, w, h, 6); c.fill();
  if (o.strong) { c.strokeStyle = rgba(o.color ?? "#ffffff", 0.6); c.lineWidth = 1; c.stroke(); }
  if (o.dot) { c.fillStyle = o.dot; c.beginPath(); c.arc(x0 + pad + 3.5, y, 3.5, 0, 7); c.fill(); }
  c.fillStyle = o.color ?? "#ece8ff";
  c.textBaseline = "middle"; c.textAlign = "left";
  c.fillText(text, x0 + pad + dot, y + 0.5);
  return { x: x0, y: y0, w, h };
}

/** Group names, rows and dates of a flat graph. */
export function drawNames(c: CanvasRenderingContext2D, e: Env, l: Layout | null, view: View, showLabels: boolean) {
  if (!l) return;
  if (view.mode === "timeline") {
    for (const x of l.lanes) tag(c, x.label, 10, e.world(0, x.y).y, { align: "left", dot: x.color });
    for (const t of l.ticks) {
      const p = e.world(t.x, t.y);
      c.fillStyle = "rgba(220,212,255,.75)"; c.font = `10px ${FONT}`; c.textAlign = "center"; c.textBaseline = "top";
      c.fillText(t.label, p.x, p.y + 5); c.fillRect(p.x, p.y - 5, 1, 7);
    }
    return;
  }
  if (!showLabels && view.mode !== "cluster") return;
  for (const g of l.groups) {
    const p = e.world(g.x, g.y + (view.mode === "cluster" ? g.r + 1 : 0)), up = view.mode === "cluster" ? 8 : view.style === "solar" ? -(g.r * e.unit + 12) : 0;
    tag(c, `${g.label} (${g.count})`, p.x, p.y - up, { color: "#ffffff", size: view.mode === "cluster" ? 12 : 11, bold: true, dot: g.color });
  }
}
