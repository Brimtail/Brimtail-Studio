import { beforeAll, describe, expect, it } from "vitest";
import type { GraphData, GraphNodeType } from "@brimtail/shared-types";
import { activityDays, arrange } from "../apps/desktop/src/graph/layouts.js";
import { DEFAULT_G, type Mode, STYLES, type Style, paletteOf, readSettings } from "../apps/desktop/src/graph/look.js";
import { Director, EFFECTS, type EffectId, type Env, REAL_FX, ambientFx, realEvents } from "../apps/desktop/src/graph/effects.js";

// A stand-in for the drawing surface: takes every call, and fails on numbers a real canvas would choke on.
const bad: string[] = [];
let calls = 0;
const ctx = (): any =>
  new Proxy({} as Record<string, unknown>, {
    get: (o, k) =>
      k in o ? o[k as string] : (...a: unknown[]) => {
        calls++;
        if (a.some((x) => typeof x === "number" && !Number.isFinite(x)) || (k === "arc" && (a[2] as number) < 0) || (k === "createRadialGradient" && ((a[2] as number) < 0 || (a[5] as number) < 0))) bad.push(`${String(k)}(${a.join()})`);
        return { addColorStop: (at: number) => { if (!(at >= 0 && at <= 1)) bad.push(`stop ${at}`); }, data: new Uint8ClampedArray(4), width: 1 };
      },
    set: (o, k, v) => ((o[k as string] = v), true),
  });
beforeAll(() => {
  (globalThis as any).document = { createElement: () => { const c = ctx(); return { width: 0, height: 0, getContext: () => c }; } };
});

const TYPES: GraphNodeType[] = ["project", "agent", "session", "memory", "decision", "bug", "solution", "documentation", "test", "task", "file", "message", "handoff", "checkpoint", "conversation", "lesson", "example"];
function make(n: number): GraphData {
  const nodes = Array.from({ length: n }, (_, i) => {
    const type = i < 2 ? TYPES[i] : TYPES[2 + (i % (TYPES.length - 2))];
    return { id: `${type}:${i}`, type, label: `Item ${i}`, color: "#a78bfa", agent: (i % 3 ? "claude" : "codex") as any, session_id: null, created_at: new Date(Date.UTC(2026, 11, 1 + (i % 20), i % 24)).toISOString(), ref: { kind: type, id: String(i) }, meta: {} };
  });
  return { project_id: "p", nodes, edges: nodes.slice(1).map((x, i) => ({ id: `e${i}`, source: x.id, target: nodes[Math.floor(i / 3)].id, type: "about" })) as any };
}
const MODES: Mode[] = ["global", "focus", "cluster", "timeline"];

describe("graph layouts", () => {
  for (const n of [1, 40, 700])
    it(`every style and view finds a place for all ${n} dots, the same one each time`, () => {
      const d = make(n), visible = new Set(d.nodes.map((x) => x.id));
      for (const { id: style } of STYLES)
        for (const mode of MODES)
          for (const threeD of [false, true]) {
            if (threeD && mode === "timeline") continue;
            const at = () => arrange({ mode, style, clusterBy: "agent", focus: mode === "focus" ? d.nodes[0].id : null, depth: 3, visible }, d, threeD, 1);
            const l = at(), what = `${style} ${mode} ${threeD ? "3D" : "flat"}`;
            if (!l) { expect(what).toMatch(/^clean (global|focus) flat$/); continue; }
            if (mode !== "focus") expect(l.pos.size, what).toBe(n);
            for (const p of l.pos.values()) expect(Number.isFinite(p.x + p.y + p.z) && Math.hypot(p.x, p.y, p.z) < 400, `${what} ${JSON.stringify(p)}`).toBe(true);
            expect([...at()!.pos.values()], what).toEqual([...l.pos.values()]);
          }
    });

  it("counts new things per day for the calendar", () => {
    const days = activityDays(make(40), 26, new Date(2026, 11, 28));
    expect(days.length).toBeGreaterThan(25 * 7);
    expect(days.reduce((a, x) => a + x.count, 0)).toBe(39); // the project itself doesn't count
  });
});

describe("graph settings", () => {
  it("everyone starts on the logo, and broken values fall back", () => {
    expect(DEFAULT_G).toMatchObject({ style: "logo", three_d: false, motion: "full" });
    expect(readSettings(undefined)).toEqual(DEFAULT_G);
    expect(readSettings({ style: "nope", quality: 9, logo_brightness: 900 } as any)).toEqual({ ...DEFAULT_G, logo_brightness: 100 });
    expect(readSettings({ animate: false } as any).motion).toBe("off"); // older settings
    expect(readSettings({ style: "solar", three_d: true, motion: "calm" } as any)).toMatchObject({ style: "solar", three_d: true, motion: "calm" });
  });
});

describe("graph animations", () => {
  const env = (style: Style, dots: string[]): Env => ({
    w: 1200, h: 700, t: 3, palette: paletteOf(style, "auto"), cx: 600, cy: 350, unit: 3, squash: 0.6,
    at: (id) => (dots.includes(id) ? { x: 100 + dots.indexOf(id) * 40, y: 200, r: 5, color: "#ffffff" } : null),
    world: (x, y) => ({ x: 600 + x * 3, y: 350 - y * 3 }), ids: dots, links: () => dots.slice(0, 2),
    rings: [{ r: 40, squash: 1 }], groups: [{ x: 300, y: 300, r: 50, color: "#60a5fa" }, { x: 800, y: 300, r: 60, color: "#e89a59" }], focus: dots[0] ?? null,
  });

  it("the Test button plays every animation of every graph, once each, and then stops", () => {
    for (const { id: style } of STYLES)
      for (const mode of MODES)
        for (const dots of [[], ["a", "b", "c"]]) {
          const d = new Director(), seen: string[] = [], pool = ambientFx(mode, style, true), want = [...pool, ...REAL_FX].map((x) => EFFECTS[x].label);
          let of = 0, ended = false;
          d.onCaption = (c) => (c ? (seen.push(c.label), (of = c.of)) : (ended = true));
          d.setPool(pool);
          d.test(1, { memory: "a", task: "b" });
          for (let t = 1; t < 120 && !ended; t += 0.13) {
            d.tick(t, "off"); // also with animations switched off
            const before = calls, face = d.face(t);
            d.draw(ctx(), { ...env(style, dots), t }, t, "both");
            expect(Object.values(face).every(Number.isFinite)).toBe(true);
            expect(calls).toBeGreaterThanOrEqual(before);
          }
          expect(seen, `${style} ${mode}`).toEqual(want);
          expect(of).toBe(want.length);
          expect(ended && !d.testing).toBe(true);
        }
    expect(bad).toEqual([]);
    expect(calls).toBeGreaterThan(1000);
  });

  it("every animation belongs to some graph", () => {
    const used = new Set<EffectId>(REAL_FX);
    for (const { id } of STYLES) for (const m of MODES) ambientFx(m, id, true).forEach((x) => used.add(x));
    expect([...used].sort()).toEqual(Object.keys(EFFECTS).sort());
  });

  it("nothing random plays when animations are off", () => {
    const d = new Director();
    d.setPool(ambientFx("global", "galaxy"));
    for (let t = 0; t < 200; t += 0.5) expect(d.tick(t, "off")).toBe(false);
    let played = false;
    for (let t = 200; t < 260; t += 0.2) played = d.tick(t, "full") || played;
    expect(played).toBe(true);
  });

  it("real events light up: a new memory, a new bug and a finished task", () => {
    const before = new Map([["task:1", { type: "task", status: "testing" }], ["task:2", { type: "task", status: "completed" }]]);
    const after = [{ id: "task:1", type: "task", meta: { status: "completed" } }, { id: "task:2", type: "task", meta: { status: "completed" } }, { id: "m", type: "memory", meta: {} }, { id: "b", type: "bug", meta: {} }, { id: "x", type: "message", meta: {} }];
    expect(realEvents(before, after)).toEqual([{ id: "task", node: "task:1" }, { id: "memory", node: "m" }, { id: "bug", node: "b" }]);
  });
});
