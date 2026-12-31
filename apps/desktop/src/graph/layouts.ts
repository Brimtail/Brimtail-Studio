// Where every dot goes, for each style and view. Pure maths: same data in, same places out, so a
// graph looks the same each time you open it. Everything fits in a box of about -100 to 100.
import type { GraphData, GraphNode, GraphNodeType } from "@brimtail/shared-types";
import { GRAPH_NODE_TYPES } from "@brimtail/shared-types";
import type { ClusterBy, Style } from "./look";
import { LOGO_EYES, LOGO_PARTS, type LogoPart } from "./logoPoints";

export interface Pos { x: number; y: number; z: number }
/** A named group on screen: a planet, a cluster, a region of the globe. */
export interface Group { key: string; label: string; color: string; x: number; y: number; z: number; r: number; count: number }
export interface Lane { type: GraphNodeType; label: string; color: string; y: number }
export interface Layout {
  pos: Map<string, Pos>;
  /** Half the width and height of what should fit on screen. */
  box: { x: number; y: number; cx?: number; cy?: number };
  groups: Group[];
  /** Orbits and rings to draw (radius, and how flat they're drawn). */
  rings: { r: number; squash: number; color?: string }[];
  lanes: Lane[];
  ticks: { label: string; x: number; y: number }[];
  colors: Map<string, string> | null;
}

export const GOLDEN = 2.399963229728653;
export const label = (s: string) => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** A steady "random" number from a text (0 to 1). */
export function hash(s: string, salt = 0): number {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const byAge = (a: GraphNode, b: GraphNode) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || (a.id < b.id ? -1 : 1);
const empty = (box: Layout["box"]): Layout => ({ pos: new Map(), box, groups: [], rings: [], lanes: [], ticks: [], colors: null });

/** Things that belong together in the space styles: about eight groups instead of eighteen kinds. */
export const FAMILIES: { key: string; label: string; color: string; types: GraphNodeType[] }[] = [
  { key: "agents", label: "Agents", color: "#e89a59", types: ["agent", "session"] },
  { key: "tasks", label: "Tasks", color: "#34d399", types: ["task", "handoff", "checkpoint"] },
  { key: "memories", label: "Memories", color: "#a78bfa", types: ["memory", "documentation"] },
  { key: "decisions", label: "Decisions", color: "#22d3ee", types: ["decision"] },
  { key: "lessons", label: "Lessons", color: "#f472b6", types: ["lesson", "example"] },
  { key: "bugs", label: "Bugs and fixes", color: "#fb7185", types: ["bug", "solution", "test"] },
  { key: "files", label: "Files", color: "#94a3b8", types: ["file", "attachment"] },
  { key: "chats", label: "Chats", color: "#60a5fa", types: ["conversation", "message"] },
];
const FAMILY = new Map<GraphNodeType, number>(FAMILIES.flatMap((f, i) => f.types.map((t) => [t, i] as const)));
export const familyOf = (n: GraphNode) => FAMILY.get(n.type) ?? 2;

function families(nodes: GraphNode[]) {
  const out = FAMILIES.map((f) => ({ ...f, nodes: [] as GraphNode[] }));
  for (const n of nodes) if (n.type !== "project") out[familyOf(n)].nodes.push(n);
  for (const f of out) f.nodes.sort(byAge);
  return out.filter((f) => f.nodes.length);
}

/** Evenly spread points on a ball. */
export function ballPoint(i: number, n: number): Pos {
  const y = n <= 1 ? 0 : 1 - (2 * (i + 0.5)) / n;
  const r = Math.sqrt(1 - y * y);
  return { x: Math.cos(i * GOLDEN) * r, y, z: Math.sin(i * GOLDEN) * r };
}

// ---------------- Logo ----------------

const PART: Record<GraphNodeType, LogoPart[]> = {
  agent: ["hat"], session: ["hat"], conversation: ["hat"], message: ["hat"], handoff: ["hat"],
  memory: ["band", "ears", "hat"], decision: ["band", "ears", "hat"], documentation: ["band", "ears", "hat"], solution: ["band", "ears", "hat"],
  task: ["face"], file: ["face"], bug: ["face"], test: ["face"], checkpoint: ["face"], attachment: ["face"],
  lesson: ["paws", "face"], example: ["paws", "face"], project: ["face"],
};
const logoXY = (px: number, py: number) => ({ x: ((px - 256) / 256) * 100, y: ((268 - py) / 256) * 100 });
/** The face bulges a little and the hat's brim stands out, so tilting it shows some depth. */
const logoZ = (x: number, y: number) => 20 * Math.max(0, 1 - (x * x + (y + 10) * (y + 10)) / 9000);

function logo(d: GraphData): Layout {
  const out = empty({ x: 102, y: 86 });
  const degree = new Map<string, number>();
  for (const e of d.edges) for (const id of [e.source, e.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const project = d.nodes.find((n) => n.type === "project");
  // The other eye: the most linked thing that isn't an agent, a session or a chat.
  const top = d.nodes
    .filter((n) => ["task", "memory", "decision", "bug", "lesson", "solution"].includes(n.type))
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || byAge(a, b))[0];
  [project, top].forEach((n, i) => {
    if (!n) return;
    const p = logoXY(...LOGO_EYES[i]);
    out.pos.set(n.id, { ...p, z: logoZ(p.x, p.y) + 3 });
  });
  const used = new Map<LogoPart, number>();
  for (const n of [...d.nodes].sort(byAge)) {
    if (out.pos.has(n.id)) continue;
    const parts = PART[n.type] ?? ["face"];
    const full = (p: LogoPart) => (used.get(p) ?? 0) / (LOGO_PARTS[p].length / 2);
    // Memories share the band and the ears; everything else fills its own part first.
    const part = parts.length === 3 && Math.min(full("band"), full("ears")) < 1 ? (full("band") <= full("ears") ? "band" : "ears") : parts.find((p) => full(p) < 1) ?? parts[parts.length - 1];
    const k = used.get(part) ?? 0;
    used.set(part, k + 1);
    const pts = LOGO_PARTS[part];
    const i = k % (pts.length / 2);
    const again = Math.floor(k / (pts.length / 2)); // more dots than places: a little to the side
    const p = logoXY(pts[i * 2] + again * 2.5, pts[i * 2 + 1] + again * 2);
    out.pos.set(n.id, { ...p, z: logoZ(p.x, p.y) + 2 });
  }
  return out;
}

// ---------------- Space ----------------

function galaxy(d: GraphData): Layout {
  const out = empty({ x: 104, y: 84 });
  const fam = families(d.nodes);
  const arms = Math.max(2, fam.length);
  for (const n of d.nodes) if (n.type === "project") out.pos.set(n.id, { x: 0, y: 0, z: 0 });
  fam.forEach((f, a) => {
    f.nodes.forEach((n, i) => {
      const t = (i + 0.5) / f.nodes.length;
      const r = 15 + 83 * Math.sqrt(t);
      const wide = (hash(n.id) - 0.5) * (0.95 - 0.35 * t) * ((2 * Math.PI) / arms) * 0.9;
      const ang = (a / arms) * 2 * Math.PI + r * 0.028 + wide;
      const rr = r + (hash(n.id, 3) - 0.5) * 9;
      out.pos.set(n.id, { x: Math.cos(ang) * rr, y: Math.sin(ang) * rr * 0.8, z: (hash(n.id, 5) - 0.5) * 15 * (1.25 - t) });
    });
    const ang = (a / arms) * 2 * Math.PI + 98 * 0.028;
    out.groups.push({ key: f.key, label: f.label, color: f.color, x: Math.cos(ang) * 100, y: Math.sin(ang) * 80, z: 0, r: 0, count: f.nodes.length });
  });
  return out;
}

function blackhole(d: GraphData): Layout {
  const out = empty({ x: 106, y: 68 });
  const rest = d.nodes.filter((n) => n.type !== "project").sort(byAge).reverse(); // newest first = closest
  for (const n of d.nodes) if (n.type === "project") out.pos.set(n.id, { x: 0, y: 0, z: 0 });
  rest.forEach((n, i) => {
    const r = Math.sqrt(34 * 34 + ((i + 0.5) / rest.length) * (103 * 103 - 34 * 34));
    const ang = i * GOLDEN;
    out.pos.set(n.id, { x: Math.cos(ang) * r, y: Math.sin(ang) * r * BLACKHOLE_TILT, z: (hash(n.id) - 0.5) * 5 });
  });
  return out;
}
export const BLACKHOLE_TILT = 0.58;
export const SOLAR_TILT = 0.7;

function solar(d: GraphData): Layout {
  const out = empty({ x: 118, y: 88 });
  const fam = families(d.nodes).sort((a, b) => a.nodes.length - b.nodes.length || (a.key < b.key ? -1 : 1));
  for (const n of d.nodes) if (n.type === "project") out.pos.set(n.id, { x: 0, y: 0, z: 0 });
  // Moons fill rings around their planet, so a big group simply gets a wider system of moons.
  const spread = (n: number) => 5 + 1.75 * Math.sqrt(n);
  fam.forEach((f, k) => {
    const orbit = fam.length === 1 ? 60 : 32 + (72 * k) / (fam.length - 1);
    const ang = 0.6 + k * GOLDEN;
    const cx = Math.cos(ang) * orbit, cy = Math.sin(ang) * orbit;
    const planet = 3.2 + Math.min(4.5, Math.sqrt(f.nodes.length) * 0.55);
    out.rings.push({ r: orbit, squash: SOLAR_TILT, color: f.color });
    out.groups.push({ key: f.key, label: f.label, color: f.color, x: cx, y: cy * SOLAR_TILT, z: 0, r: planet, count: f.nodes.length });
    f.nodes.forEach((n, i) => {
      const r = planet + 1.5 + (spread(f.nodes.length) - 3) * Math.sqrt((i + 0.5) / f.nodes.length);
      const a = i * GOLDEN;
      out.pos.set(n.id, { x: cx + Math.cos(a) * r, y: (cy + Math.sin(a) * r) * SOLAR_TILT, z: (hash(n.id) - 0.5) * r * 0.7 });
    });
  });
  return out;
}

export const GLOBE_R = 74;
/** Where region k of n sits on the globe (a direction). Regions keep to the middle so none is a thin edge. */
const regionAt = (k: number, n: number) => ballPoint(k, n);

function planet(d: GraphData, threeD: boolean): Layout {
  const out = empty({ x: 100, y: 84 });
  const fam = families(d.nodes);
  const total = fam.reduce((n, f) => n + f.nodes.length, 0) || 1;
  for (const n of d.nodes) if (n.type === "project") out.pos.set(n.id, threeD ? { x: 0, y: GLOBE_R + 8, z: 0 } : { x: 0, y: 0, z: 0 });
  // Biggest region first: they get their places around the globe in turn.
  [...fam].sort((a, b) => b.nodes.length - a.nodes.length).forEach((f, k) => {
    const share = f.nodes.length / total;
    if (threeD) {
      const c = regionAt(k, fam.length);
      // Two directions along the surface at c.
      const up = Math.abs(c.y) > 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
      const u = norm(cross(up, c)), v = cross(c, u);
      const reach = Math.min(1.25, 0.22 + 1.75 * Math.sqrt(share));
      f.nodes.forEach((n, i) => {
        const a = i * GOLDEN, t = reach * Math.sqrt((i + 0.5) / f.nodes.length);
        const s = Math.sin(t), co = Math.cos(t), R = GLOBE_R + 1.2;
        const dir = (q: "x" | "y" | "z") => c[q] * co + (u[q] * Math.cos(a) + v[q] * Math.sin(a)) * s;
        out.pos.set(n.id, { x: dir("x") * R, y: dir("y") * R, z: dir("z") * R });
      });
      out.groups.push({ key: f.key, label: f.label, color: f.color, x: c.x * (GLOBE_R + 7), y: c.y * (GLOBE_R + 7), z: c.z * (GLOBE_R + 7), r: 0, count: f.nodes.length });
    } else {
      // Flat: the side facing you. Regions sit around the middle; the curve squeezes the edge.
      const ang = 0.5 + (k / fam.length) * 2 * Math.PI;
      const far = fam.length === 1 ? 0 : 0.6;
      const reach = Math.min(0.42, 0.1 + 0.55 * Math.sqrt(share));
      const cx = Math.cos(ang) * far, cy = Math.sin(ang) * far;
      const bend = (x: number, y: number) => {
        const r = Math.min(1, Math.hypot(x, y)), k2 = r ? (Math.sin((r * Math.PI) / 2) * GLOBE_R * 0.985) / r : 0;
        return { x: x * k2, y: y * k2 };
      };
      f.nodes.forEach((n, i) => {
        const a = i * GOLDEN, t = reach * Math.sqrt((i + 0.5) / f.nodes.length);
        out.pos.set(n.id, { ...bend(cx + Math.cos(a) * t, cy + Math.sin(a) * t), z: 0 });
      });
      out.groups.push({ key: f.key, label: f.label, color: f.color, ...bend(Math.cos(ang) * 1.0, Math.sin(ang) * 1.0), z: 0, r: 0, count: f.nodes.length });
      const g = out.groups[out.groups.length - 1];
      g.x *= 1.12; g.y *= 1.08;
    }
  });
  return out;
}
const cross = (a: Pos, b: Pos): Pos => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const norm = (a: Pos): Pos => { const l = Math.hypot(a.x, a.y, a.z) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };

/** Clean in 3D: linked things pull together, everything else pushes apart. */
export function forces3d(d: GraphData, strength = 1): Layout {
  const out = empty({ x: 110, y: 95 });
  const n = d.nodes.length;
  const index = new Map(d.nodes.map((x, i) => [x.id, i]));
  const P = new Float32Array(n * 3), F = new Float32Array(n * 3);
  d.nodes.forEach((x, i) => {
    const p = ballPoint(i, n), r = 40 + 55 * hash(x.id);
    P.set([p.x * r, p.y * r, p.z * r], i * 3);
  });
  const links = d.edges.map((e) => [index.get(e.source), index.get(e.target)] as const).filter((l): l is readonly [number, number] => l[0] !== undefined && l[1] !== undefined);
  const deg = new Float32Array(n);
  for (const [a, b] of links) deg[a]++, deg[b]++;
  const rounds = n > 1200 ? 25 : n > 600 ? 60 : 140;
  for (let it = 0; it < rounds; it++) {
    F.fill(0);
    const cool = 9 * (1 - it / rounds) + 0.3;
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const dx = P[i * 3] - P[j * 3], dy = P[i * 3 + 1] - P[j * 3 + 1], dz = P[i * 3 + 2] - P[j * 3 + 2];
        const f = 90 / (dx * dx + dy * dy + dz * dz + 0.5);
        F[i * 3] += dx * f; F[i * 3 + 1] += dy * f; F[i * 3 + 2] += dz * f;
        F[j * 3] -= dx * f; F[j * 3 + 1] -= dy * f; F[j * 3 + 2] -= dz * f;
      }
    for (const [a, b] of links)
      for (let k = 0; k < 3; k++) {
        const f = ((P[a * 3 + k] - P[b * 3 + k]) * 0.35 * strength) / Math.sqrt(Math.min(deg[a], deg[b]) || 1);
        F[a * 3 + k] -= f; F[b * 3 + k] += f;
      }
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) F[i * 3 + k] -= P[i * 3 + k] * 0.06;
      const l = Math.hypot(F[i * 3], F[i * 3 + 1], F[i * 3 + 2]) || 1, m = Math.min(cool, l) / l;
      for (let k = 0; k < 3; k++) P[i * 3 + k] += F[i * 3 + k] * m;
    }
  }
  let max = 1;
  for (let i = 0; i < n; i++) max = Math.max(max, Math.hypot(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]));
  d.nodes.forEach((x, i) => out.pos.set(x.id, { x: (P[i * 3] / max) * 100, y: (P[i * 3 + 1] / max) * 100, z: (P[i * 3 + 2] / max) * 100 }));
  return out;
}

/** The Global view in one of the styles. Clean's flat places come from the saved map, not from here. */
export function styleLayout(style: Style, d: GraphData, threeD: boolean, strength = 1): Layout {
  if (style === "logo") return logo(d);
  if (style === "clean") return forces3d(d, strength);
  if (style === "planet") return planet(d, threeD);
  const flat = style === "galaxy" ? galaxy(d) : style === "blackhole" ? blackhole(d) : solar(d);
  if (!threeD) return flat;
  // The same disc without the flattening, lying down: you tilt it yourself.
  const squash = style === "galaxy" ? 0.8 : style === "blackhole" ? BLACKHOLE_TILT : SOLAR_TILT;
  const lay = (p: Pos): Pos => ({ x: p.x, y: p.z, z: -p.y / squash });
  return { ...flat, pos: new Map([...flat.pos].map(([id, p]) => [id, lay(p)])), groups: flat.groups.map((g) => ({ ...g, ...lay(g) })), rings: flat.rings.map((r) => ({ ...r, squash: 1 })) };
}

// ---------------- Focus ----------------

/** The focused thing in the middle, and a ring for every step away from it. */
export function focusLayout(d: GraphData, focus: string, depth: number, threeD: boolean, allowed: (id: string) => boolean = () => true): Layout {
  const near = new Map<string, string[]>();
  for (const e of d.edges) {
    near.set(e.source, [...(near.get(e.source) ?? []), e.target]);
    near.set(e.target, [...(near.get(e.target) ?? []), e.source]);
  }
  const rings: string[][] = [[focus]];
  const parent = new Map<string, string>();
  const seen = new Set([focus]);
  for (let k = 0; k < depth; k++) {
    const next: string[] = [];
    for (const id of rings[k]) for (const m of near.get(id) ?? []) if (!seen.has(m) && allowed(m)) (seen.add(m), parent.set(m, id), next.push(m));
    if (!next.length) break;
    rings.push(next);
  }
  // Each ring is wide enough for its dots, and at least one step out from the one before.
  const radius = [0];
  for (let k = 1; k < rings.length; k++) radius.push(Math.max(radius[k - 1] + 26, threeD ? Math.sqrt(rings[k].length) * 5 : (rings[k].length * 4.6) / (2 * Math.PI)));
  const max = radius[radius.length - 1] || 30;
  const out = empty({ x: max + 18, y: max + 10 });
  const angle = new Map<string, number>([[focus, Math.PI / 2]]);
  out.pos.set(focus, { x: 0, y: 0, z: 0 });
  for (let k = 1; k < rings.length; k++) {
    // Children sit near their parent's direction, so links don't cross the middle.
    const order = rings[k].map((id, i) => ({ id, a: k === 1 ? (i / rings[k].length) * 2 * Math.PI : angle.get(parent.get(id)!)! })).sort((p, q) => p.a - q.a || (p.id < q.id ? -1 : 1));
    order.forEach((o, i) => {
      const a = (i / order.length) * 2 * Math.PI + (k % 2 ? Math.PI / 2 : Math.PI / 2 + Math.PI / order.length);
      angle.set(o.id, a);
      if (threeD) {
        const p = ballPoint(i, order.length);
        out.pos.set(o.id, { x: p.x * radius[k], y: p.y * radius[k], z: p.z * radius[k] });
      } else out.pos.set(o.id, { x: Math.cos(a) * radius[k], y: Math.sin(a) * radius[k], z: 0 });
    });
    out.rings.push({ r: radius[k], squash: 1 });
  }
  return out;
}

// ---------------- Cluster ----------------

export const CLUSTER_COLORS = ["#8b7cf6", "#60a5fa", "#e89a59", "#34d399", "#f472b6", "#facc15", "#22d3ee", "#a3e635", "#fb7185", "#94a3b8"];

const AGENT_GROUP: Record<string, string> = { Codex: "#60a5fa", Claude: "#e89a59", You: "#34d399", "Shared / none": "#a78bfa" };
/** A group's colour; agents keep the colours they have everywhere else. */
export const clusterColor = (key: string, by: ClusterBy, i: number) => (by === "agent" ? AGENT_GROUP[key] : undefined) ?? CLUSTER_COLORS[i % CLUSTER_COLORS.length];

/** The group a dot belongs to in Cluster view. */
export function clusterKey(n: GraphNode, by: ClusterBy): string {
  if (by === "agent") return n.agent === "codex" ? "Codex" : n.agent === "claude" ? "Claude" : n.agent === "user" ? "You" : "Shared / none";
  if (by === "type") return label(n.type);
  const m = n.meta as any;
  return m.category ? label(m.category) : m.status ? `Task: ${label(m.status)}` : label(n.type);
}

export function clusterLayout(d: GraphData, by: ClusterBy, threeD: boolean): Layout {
  const groups = new Map<string, GraphNode[]>();
  for (const n of d.nodes) {
    const k = clusterKey(n, by);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(n);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  const radii = ordered.map(([, g]) => (threeD ? 4.2 * Math.cbrt(g.length) + 5 : 3.2 * Math.sqrt(g.length) + 5));
  const placed: Pos[] = [];
  // Biggest in the middle; each next one goes to the nearest free spot around it.
  ordered.forEach((_, i) => {
    if (!i) return void placed.push({ x: 0, y: 0, z: 0 });
    for (let step = 0; ; step++) {
      const r = radii[0] + radii[i] + 5 + step * 0.35, a = step * GOLDEN + i;
      const b = ballPoint(step % 97, 97);
      const p = threeD ? { x: b.x * r, y: b.y * r * 0.8, z: b.z * r } : { x: Math.cos(a) * r * 1.15, y: Math.sin(a) * r * 0.85, z: 0 };
      if (placed.every((q, j) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) >= radii[i] + radii[j] + 5)) return void placed.push(p);
    }
  });
  let x0 = 0, x1 = 0, y0 = 0, y1 = 0;
  placed.forEach((p, i) => { x0 = Math.min(x0, p.x - radii[i]); x1 = Math.max(x1, p.x + radii[i]); y0 = Math.min(y0, p.y - radii[i]); y1 = Math.max(y1, p.y + radii[i] + 5); });
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const out = empty({ x: (x1 - x0) / 2 + 4, y: (y1 - y0) / 2 + 4 });
  out.colors = new Map();
  ordered.forEach(([k, g], gi) => {
    const color = clusterColor(k, by, gi), c = { x: placed[gi].x - cx, y: placed[gi].y - cy, z: placed[gi].z };
    out.groups.push({ key: k, label: k, color, ...c, r: radii[gi], count: g.length });
    g.sort(byAge).forEach((n, i) => {
      out.colors!.set(n.id, color);
      const t = (i + 0.5) / g.length;
      if (threeD) {
        const p = ballPoint(i, g.length), r = (radii[gi] - 3) * Math.cbrt(hash(n.id) * 0.6 + 0.4);
        out.pos.set(n.id, { x: c.x + p.x * r, y: c.y + p.y * r, z: c.z + p.z * r });
      } else {
        const r = (radii[gi] - 4) * Math.sqrt(t), a = i * GOLDEN;
        out.pos.set(n.id, { x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r, z: 0 });
      }
    });
  });
  return out;
}

// ---------------- Timeline ----------------

/** Left to right in the order things were made, one row per kind, with dates underneath. */
export function timelineLayout(d: GraphData): Layout {
  const dated = d.nodes.filter((n) => n.created_at).sort(byAge);
  const rank = new Map(dated.map((n, i) => [n.id, i]));
  const types = GRAPH_NODE_TYPES.filter((t) => d.nodes.some((n) => n.type === t));
  const LANE = 13;
  const W = Math.max(150, Math.min(420, dated.length * 1.6)), step = W / Math.max(1, dated.length - 1);
  const H = (types.length - 1) * LANE;
  const out = empty({ x: W / 2 + 26, y: H / 2 + 16, cx: -8, cy: -4 });
  const per = new Map<string, number>();
  for (const n of [...d.nodes].sort(byAge)) {
    const lane = types.indexOf(n.type), k = per.get(n.type) ?? 0;
    per.set(n.type, k + 1);
    const r = rank.get(n.id);
    out.pos.set(n.id, { x: r === undefined ? -W / 2 - 7 - (k % 4) * 2.4 : r * step - W / 2, y: H / 2 - lane * LANE + ((k % 3) - 1) * 2.6, z: 0 });
  }
  out.lanes = types.map((t, i) => ({ type: t, label: `${label(t)} (${per.get(t)})`, color: d.nodes.find((n) => n.type === t)?.color ?? "#94a3b8", y: H / 2 - i * LANE }));
  const count = Math.min(7, dated.length);
  for (let i = 0; i < count; i++) {
    const idx = count === 1 ? 0 : Math.round((i / (count - 1)) * (dated.length - 1));
    const at = new Date(dated[idx].created_at!);
    out.ticks.push({ label: `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`, x: idx * step - W / 2, y: -H / 2 - 9 });
  }
  return out;
}

/** How much happened each day, for the calendar above the Timeline. */
export function activityDays(d: GraphData, weeks = 26, today = new Date()): { day: string; count: number; color: string | null; top: string | null }[] {
  const key = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  const by = new Map<string, Map<number, number>>();
  for (const n of d.nodes) {
    if (!n.created_at || n.type === "project") continue;
    const k = key(new Date(n.created_at));
    const m = by.get(k) ?? new Map<number, number>();
    m.set(familyOf(n), (m.get(familyOf(n)) ?? 0) + 1);
    by.set(k, m);
  }
  const out: ReturnType<typeof activityDays> = [];
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (weeks - 1) * 7 - today.getDay());
  for (let i = 0; ; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (day > today) break;
    const m = by.get(key(day));
    const top = m ? [...m.entries()].sort((a, b) => b[1] - a[1])[0][0] : -1;
    out.push({ day: key(day), count: m ? [...m.values()].reduce((a, b) => a + b, 0) : 0, color: m ? FAMILIES[top].color : null, top: m ? FAMILIES[top].label : null });
  }
  return out;
}

/**
 * Where everything goes for what's on screen, or null for the flat Clean map: that one comes from the
 * saved places (and what you dragged), not from here.
 */
export function arrange(v: { mode: "global" | "focus" | "cluster" | "timeline"; style: Style; clusterBy: ClusterBy; focus: string | null; depth: number; visible: Set<string> }, d: GraphData, threeD: boolean, strength = 1): Layout | null {
  if (v.mode === "timeline") return timelineLayout(d);
  if (v.mode === "cluster") return clusterLayout(d, v.clusterBy, threeD);
  if (v.mode === "focus" && v.focus && d.nodes.some((n) => n.id === v.focus)) return focusLayout(d, v.focus, v.depth, threeD, (id) => v.visible.has(id));
  if (v.style === "clean" && !threeD) return null;
  return styleLayout(v.style, d, threeD, strength);
}
