// How the knowledge graph looks: styles, colours, and the settings behind them.
import { NODE_COLORS } from "@brimtail/shared-types";
import type { GraphNode, GraphNodeType, Settings } from "@brimtail/shared-types";

export type Mode = "global" | "focus" | "cluster" | "timeline";
export type Style = "logo" | "galaxy" | "blackhole" | "solar" | "planet" | "clean";
export type Motion = "off" | "calm" | "full";
export type Quality = "low" | "medium" | "high";
export type Tint = "auto" | "violet" | "ocean" | "ember" | "forest" | "rose";
export type ClusterBy = "agent" | "type" | "kind";

export const STYLES: { id: Style; label: string; hint: string }[] = [
  { id: "logo", label: "Logo", hint: "The raccoon. Its parts fill up as the project grows: hat = agents and chats, hat band and ears = memories, face = tasks and files, paws = lessons" },
  { id: "galaxy", label: "Galaxy", hint: "Spiral arms, one per kind of thing. The newest things are at the edge" },
  { id: "blackhole", label: "Black hole", hint: "Everything circles the project in a glowing disc. The newest things are closest" },
  { id: "solar", label: "Solar system", hint: "The project is the sun and every kind of thing is a planet with its own moons" },
  { id: "planet", label: "Planet", hint: "A glowing globe with a region for every kind of thing" },
  { id: "clean", label: "Clean", hint: "Dots placed by how they're linked. You can drag them where you want" },
];

export interface GraphLook {
  style: Style;
  three_d: boolean;
  motion: Motion;
  quality: Quality;
  tint: Tint;
  /** How visible the raccoon is, 0 to 100. */
  logo_brightness: number;
}
export interface GraphSettings extends GraphLook {
  animate: boolean;
  node_size: number;
  link_strength: number;
  show_labels: boolean;
}
export const DEFAULT_G: GraphSettings = { animate: true, node_size: 6, link_strength: 1, show_labels: true, style: "logo", three_d: false, motion: "full", quality: "medium", tint: "auto", logo_brightness: 35 };

/** Saved settings with anything missing or unknown filled in (older settings have no style). */
export function readSettings(saved: Partial<Settings["graph"]> | undefined, reducedMotion = false): GraphSettings {
  const s: any = saved ?? {};
  const pick = <T,>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  return {
    animate: typeof s.animate === "boolean" ? s.animate : DEFAULT_G.animate,
    node_size: num(s.node_size, 2, 14, DEFAULT_G.node_size),
    link_strength: num(s.link_strength, 0, 3, DEFAULT_G.link_strength),
    show_labels: typeof s.show_labels === "boolean" ? s.show_labels : DEFAULT_G.show_labels,
    style: pick(s.style, STYLES.map((x) => x.id), DEFAULT_G.style),
    three_d: s.three_d === true,
    motion: pick(s.motion, ["off", "calm", "full"] as const, reducedMotion || s.animate === false ? "off" : DEFAULT_G.motion),
    quality: pick(s.quality, ["low", "medium", "high"] as const, DEFAULT_G.quality),
    tint: pick(s.tint, ["auto", "violet", "ocean", "ember", "forest", "rose"] as const, DEFAULT_G.tint),
    logo_brightness: num(s.logo_brightness, 5, 100, DEFAULT_G.logo_brightness),
  };
}

/** Background colours: two for the base fade, three for the clouds, one for glows. */
export interface Palette { top: string; bottom: string; clouds: [string, string, string]; glow: string; line: string }
const P = {
  violet: { top: "#160b33", bottom: "#2a1152", clouds: ["#6d3bd1", "#b04be0", "#3d4fd6"], glow: "#b79bff", line: "#8d78d8" },
  ocean: { top: "#04122e", bottom: "#0a2c52", clouds: ["#1c62c9", "#1aa3b8", "#4a48d0"], glow: "#7fd0ff", line: "#5f93d6" },
  ember: { top: "#160a12", bottom: "#33130f", clouds: ["#c4501b", "#8c2350", "#e08a2a"], glow: "#ffb35c", line: "#c98a5c" },
  forest: { top: "#04191a", bottom: "#0b3530", clouds: ["#1c8f6b", "#2f6fb5", "#7ab341"], glow: "#86f0bd", line: "#5fae95" },
  rose: { top: "#1c0a2c", bottom: "#451343", clouds: ["#d0408f", "#7a3fd0", "#f0788c"], glow: "#ff9ed2", line: "#c678b4" },
} satisfies Record<string, Palette>;
const STYLE_TINT: Record<Style, Exclude<Tint, "auto">> = { logo: "violet", galaxy: "violet", blackhole: "ember", solar: "ocean", planet: "rose", clean: "ocean" };
export const TINTS: { id: Tint; label: string }[] = [
  { id: "auto", label: "Style's own" }, { id: "violet", label: "Violet" }, { id: "ocean", label: "Ocean" }, { id: "ember", label: "Ember" }, { id: "forest", label: "Forest" }, { id: "rose", label: "Rose" },
];
export const paletteOf = (style: Style, tint: Tint): Palette => P[tint === "auto" ? STYLE_TINT[style] : tint] as Palette;

export const LEGEND: [string, string][] = [
  ["Shared memory", NODE_COLORS.shared_memory], ["Codex", NODE_COLORS.codex], ["Claude", NODE_COLORS.claude], ["Completed", NODE_COLORS.completed],
  ["Bug", NODE_COLORS.bug], ["Pending task", NODE_COLORS.pending], ["Decision", NODE_COLORS.decision], ["File / doc", NODE_COLORS.file], ["Project", NODE_COLORS.project],
  ["Chat", NODE_COLORS.conversation], ["Lesson", NODE_COLORS.lesson], ["Example", NODE_COLORS.example],
];

/** Important things are drawn bigger so they stand out: decisions, bugs and tasks. */
export const BASE_SIZE: Partial<Record<GraphNodeType, number>> = { project: 2.2, agent: 1.8, session: 1.1, task: 1.4, decision: 1.6, bug: 1.6, handoff: 1.2, message: 0.7, file: 0.85, conversation: 1.3, lesson: 1.3, example: 1.2, attachment: 0.8 };
export const sizeOf = (n: GraphNode, nodeSize: number, flat = false) => nodeSize * (BASE_SIZE[n.type] ?? 1) * (flat ? 0.62 : 1);

/** What a graph view needs to know to draw every dot and link. The page works it out once per change. */
export interface View {
  mode: Mode;
  style: Style;
  clusterBy: ClusterBy;
  focus: string | null;
  depth: number;
  /** Dots that pass the filters. */
  visible: Set<string>;
  /** Dots that match the search (null = no search). */
  match: Set<string> | null;
  selected: string | null;
  path: string[] | null;
  keyLinksOnly: boolean;
}

/** Kinds of thing whose links are hidden by "Key links only" (they connect to almost everything). */
export const NOISY = new Set<GraphNodeType>(["message", "session"]);

/** What the page can ask a graph view to do. */
export interface GraphHandle {
  recenter(): void;
  flyTo(id: string): void;
  relayout(): void;
  /** Plays every animation of what's on screen, one after the other. */
  test(): void;
  stopTest(): void;
}

export const hexRgb = (hex: string): [number, number, number] => {
  const h = hex.replace("#", "");
  const v = parseInt(h.length === 3 ? [...h].map((c) => c + c).join("") : h.slice(0, 6), 16);
  return Number.isNaN(v) ? [160, 160, 180] : [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};
export const rgba = (hex: string, a: number) => {
  const [r, g, b] = hexRgb(hex);
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
};
export const mix = (a: string, b: string, t: number) => {
  const A = hexRgb(a), B = hexRgb(b);
  return `#${A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
};
