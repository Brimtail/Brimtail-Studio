// Everything that moves on the graphs now and then: shooting stars, comets, sun flares, the raccoon
// blinking, and little shows for real things that happen (a memory saved, a task finished). Each one
// is drawn on a flat layer over (or under) the graph, so the flat and the 3D graphs share them all.
import type { Mode, Motion, Palette, Style } from "./look";
import { rgba } from "./look";
import { hash } from "./layouts";
import { LOGO_BAND_TOP, LOGO_EYE_SHAPES } from "./logoPoints";
import { type Face, drawGlow } from "./sky";

export interface Spot { x: number; y: number; r: number; color: string }
/** What an effect can see of the graph on screen (all in pixels). */
export interface Env {
  w: number;
  h: number;
  /** Seconds, for steady movement. */
  t: number;
  palette: Palette;
  /** The middle of the graph, how many pixels one graph unit is, and how flat its disc is seen. */
  cx: number;
  cy: number;
  unit: number;
  squash: number;
  at(id: string): Spot | null;
  /** A place on the graph (graph units) on screen. */
  world(x: number, y: number): { x: number; y: number };
  ids: string[];
  links(id: string): string[];
  rings: { r: number; squash: number; color?: string }[];
  groups: Spot[];
  focus: string | null;
}
type Ctx = CanvasRenderingContext2D;
export interface Effect {
  id: string;
  label: string;
  /** How long it lasts, in seconds. */
  secs: number;
  layer: "back" | "front";
  /** Draws it at p (0 = start, 1 = end). seed is a different number every time it plays. */
  draw?(c: Ctx, e: Env, p: number, seed: number, node?: string): void;
  /** Moves the raccoon's face. */
  face?(f: Face, p: number, seed: number): void;
}

const TAU = Math.PI * 2;
const rnd = (seed: number, k: number) => hash("fx", seed * 131 + k);
/** 0 at both ends, 1 in the middle. */
const swell = (p: number) => Math.sin(Math.PI * Math.max(0, Math.min(1, p)));
const ease = (p: number) => 1 - Math.pow(1 - p, 3);
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const lit = (c: Ctx, f: () => void) => {
  c.save();
  c.globalCompositeOperation = "lighter";
  f();
  c.restore();
};
/** A place on the raccoon (logo pixels) on screen, and how big one logo pixel is there. */
const onLogo = (e: Env, x: number, y: number) => ({ ...e.world(((x - 256) / 256) * 100, ((268 - y) / 256) * 100), px: (e.unit * 100) / 256 });
/** The point at q (0 to 1) along a line of points. */
function along(line: [number, number][], q: number): [number, number] {
  const at = q * (line.length - 1), i = Math.min(line.length - 2, Math.floor(at)), k = at - i;
  return [line[i][0] + (line[i + 1][0] - line[i][0]) * k, line[i][1] + (line[i + 1][1] - line[i][1]) * k];
}
/** The eyes light up, stay lit with a slow flicker, and fade. */
const eyeLight = (p: number) => ease(clamp(p / 0.22)) * (1 - clamp((p - 0.7) / 0.3)) * (0.9 + 0.1 * Math.sin(p * TAU * 3));
function streak(c: Ctx, x0: number, y0: number, x1: number, y1: number, width: number, color: string, alpha: number) {
  if (alpha <= 0.01) return;
  const g = c.createLinearGradient(x0, y0, x1, y1);
  g.addColorStop(0, rgba(color, 0));
  g.addColorStop(0.7, rgba(color, alpha * 0.45));
  g.addColorStop(1, rgba("#ffffff", alpha));
  c.strokeStyle = g;
  c.lineWidth = width;
  c.lineCap = "round";
  c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke();
}
function ring(c: Ctx, x: number, y: number, r: number, squash: number, color: string, alpha: number, width = 2) {
  if (alpha <= 0.01 || r <= 0) return;
  c.strokeStyle = rgba(color, alpha);
  c.lineWidth = width;
  c.beginPath(); c.ellipse(x, y, r, Math.max(0.5, r * squash), 0, 0, TAU); c.stroke();
}
function spikes(c: Ctx, x: number, y: number, r: number, color: string, alpha: number) {
  for (const [dx, dy] of [[1, 0], [0, 1]]) {
    const g = c.createLinearGradient(x - dx * r, y - dy * r, x + dx * r, y + dy * r);
    g.addColorStop(0, rgba(color, 0)); g.addColorStop(0.5, rgba("#ffffff", alpha)); g.addColorStop(1, rgba(color, 0));
    c.strokeStyle = g; c.lineWidth = 1.6;
    c.beginPath(); c.moveTo(x - dx * r, y - dy * r); c.lineTo(x + dx * r, y + dy * r); c.stroke();
  }
}
function shoot(c: Ctx, e: Env, p: number, x: number, y: number, ang: number, len: number, color: string) {
  if (p <= 0 || p >= 1) return;
  const head = len * ease(p), tail = Math.max(0, head - len * 0.6 * swell(p) - 12);
  const dx = Math.cos(ang), dy = Math.sin(ang), a = swell(Math.min(1, p * 1.05));
  const x0 = x + dx * tail, y0 = y + dy * tail, x1 = x + dx * head, y1 = y + dy * head;
  streak(c, x0, y0, x1, y1, 8, color, a * 0.35);
  streak(c, x0, y0, x1, y1, 3, color, a);
  drawGlow(c, color, x1, y1, 30, a * 0.8);
  drawGlow(c, "#ffffff", x1, y1, 13, a);
}
/** Lights the dots a moving wave touches. near(spot) = 0 to 1. */
function touch(c: Ctx, e: Env, near: (s: Spot) => number, power = 0.8) {
  for (const id of e.ids) {
    const s = e.at(id);
    if (!s) continue;
    const n = near(s);
    if (n > 0.02) drawGlow(c, s.color, s.x, s.y, s.r * 3 + 14, n * power);
  }
}
const dist = (s: { x: number; y: number }, e: Env) => Math.hypot(s.x - e.cx, (s.y - e.cy) / Math.max(0.12, e.squash)) / Math.max(0.01, e.unit);
const someDot = (e: Env, seed: number, k = 0) => (e.ids.length ? e.at(e.ids[Math.floor(rnd(seed, k) * e.ids.length)]) : null);

const FX = {
  shootingStar: {
    label: "Shooting star", secs: 1.6, layer: "back",
    draw: (c, e, p, s) => lit(c, () => {
      const left = rnd(s, 1) < 0.5;
      shoot(c, e, p, e.w * (left ? 0.02 + rnd(s, 2) * 0.45 : 0.98 - rnd(s, 2) * 0.45), e.h * (0.02 + rnd(s, 3) * 0.3), left ? 0.32 + rnd(s, 4) * 0.35 : Math.PI - 0.32 - rnd(s, 4) * 0.35, e.w * 0.45, e.palette.glow);
    }),
  },
  meteors: {
    label: "Meteor shower", secs: 3.2, layer: "back",
    draw: (c, e, p, s) => lit(c, () => {
      for (let i = 0; i < 12; i++) shoot(c, e, (p - (i / 12) * 0.66) / 0.34, e.w * (0.05 + rnd(s, i * 3) * 0.85), e.h * rnd(s, i * 3 + 1) * 0.55, 0.62 + rnd(s, i * 3 + 2) * 0.08, e.w * 0.26, i % 3 ? e.palette.glow : "#ffffff");
    }),
  },
  comet: {
    label: "Comet", secs: 5, layer: "back",
    draw: (c, e, p, s) => lit(c, () => {
      const down = rnd(s, 1) < 0.5 ? 1 : -1, y0 = e.h * (down > 0 ? 0.08 + rnd(s, 2) * 0.25 : 0.9 - rnd(s, 2) * 0.25);
      const x = -80 + (e.w + 260) * p, y = y0 + down * e.h * 0.35 * p * p, vx = e.w + 260, vy = down * e.h * 0.7 * p;
      const l = Math.hypot(vx, vy), dx = vx / l, dy = vy / l, a = clamp(p * 8) * clamp((1 - p) * 8);
      for (let i = 0; i < 3; i++) {
        const len = 260 - i * 55, wide = 26 - i * 9, g = c.createLinearGradient(x, y, x - dx * len, y - dy * len);
        const col = i === 0 ? "#7fd0ff" : i === 1 ? e.palette.glow : "#ffffff";
        g.addColorStop(0, rgba(col, 0.42 * a)); g.addColorStop(1, rgba(col, 0));
        c.fillStyle = g;
        c.beginPath(); c.moveTo(x - dy * 5, y + dx * 5); c.lineTo(x - dx * len - dy * wide, y - dy * len + dx * wide); c.lineTo(x - dx * len + dy * wide, y - dy * len - dx * wide); c.lineTo(x + dy * 5, y - dx * 5); c.fill();
      }
      for (let i = 0; i < 16; i++) {
        const q = (rnd(s, i + 9) + e.t * 0.7) % 1;
        drawGlow(c, "#cfeaff", x - dx * 230 * q - dy * (rnd(s, i + 40) - 0.5) * 40 * q, y - dy * 230 * q + dx * (rnd(s, i + 40) - 0.5) * 40 * q, 5, (1 - q) * 0.8 * a);
      }
      drawGlow(c, "#bfe8ff", x, y, 46, a); drawGlow(c, "#ffffff", x, y, 17, a);
    }),
  },
  starFlare: {
    label: "Star flare", secs: 2.4, layer: "back",
    draw: (c, e, p, s) => lit(c, () => {
      const x = e.w * (0.1 + rnd(s, 1) * 0.8), y = e.h * (0.1 + rnd(s, 2) * 0.75), a = Math.pow(swell(p), 2);
      drawGlow(c, e.palette.clouds[1], x, y, 130 * a + 10, a * 0.7); drawGlow(c, "#ffffff", x, y, 34 * a + 4, a);
      spikes(c, x, y, 110 * a, e.palette.glow, a);
      ring(c, x, y, 150 * ease(p), 1, e.palette.glow, (1 - p) * 0.35, 1.4);
    }),
  },
  wave: {
    label: "Light spreading through the arms", secs: 3.4, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      const at = p * 125;
      drawGlow(c, "#fff1d0", e.cx, e.cy, 60 * e.unit * 0.5, (1 - p) * 0.8);
      touch(c, e, (s) => clamp(1 - Math.abs(dist(s, e) - at) / 13));
    }),
  },
  beams: {
    label: "Light beams", secs: 3, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      const a = Math.pow(swell(p), 0.7), len = e.h * 0.75 * ease(Math.min(1, p * 2.2)), u = e.unit;
      for (const d of [-1, 1]) for (const [wide, col, al] of [[15, e.palette.clouds[0], 0.35], [7, e.palette.glow, 0.5], [2.2, "#ffffff", 0.85]] as const) {
        const g = c.createLinearGradient(e.cx, e.cy, e.cx, e.cy + d * len);
        g.addColorStop(0, rgba(col, al * a)); g.addColorStop(1, rgba(col, 0));
        c.fillStyle = g;
        c.beginPath(); c.moveTo(e.cx - u * 1.5, e.cy); c.lineTo(e.cx - u * wide, e.cy + d * len); c.lineTo(e.cx + u * wide, e.cy + d * len); c.lineTo(e.cx + u * 1.5, e.cy); c.fill();
      }
    }),
  },
  pulledStar: {
    label: "A star pulled in", secs: 3.6, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      const a0 = rnd(s, 1) * TAU, spot = (q: number) => {
        const r = (118 * Math.pow(1 - q, 0.75) + 13) * e.unit, a = a0 + q * q * 9.5;
        return { x: e.cx + Math.cos(a) * r, y: e.cy + Math.sin(a) * r * e.squash };
      };
      for (let i = 26; i >= 0; i--) {
        const q = p - i * 0.007;
        if (q < 0) continue;
        const o = spot(q);
        drawGlow(c, i ? e.palette.glow : "#ffffff", o.x, o.y, (i ? 17 - i * 0.45 : 30) * (1.2 - q * 0.5), (1 - i / 28) * clamp((1 - p) * 9));
      }
      if (p > 0.9) drawGlow(c, "#fff3d6", e.cx, e.cy, 52 * e.unit * 0.8, swell((p - 0.9) * 10) * 0.9);
    }),
  },
  ripple: {
    label: "Ripples in space", secs: 3, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      for (let i = 0; i < 4; i++) {
        const q = clamp(p * 1.45 - i * 0.15);
        ring(c, e.cx, e.cy, (16 + 125 * ease(q)) * e.unit, e.squash, i % 2 ? e.palette.glow : "#ffffff", q > 0 && q < 1 ? (1 - q) * 0.75 : 0, 3.5 - i * 0.6);
      }
      touch(c, e, (s) => clamp(1 - Math.abs(dist(s, e) - (16 + 125 * ease(p))) / 10), 0.7);
    }),
  },
  ringFlare: {
    label: "Flare running round the ring", secs: 2.8, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      const a0 = rnd(s, 1) * TAU + p * TAU * 1.5, r = 22 * e.unit;
      for (let i = 0; i < 22; i++) {
        const a = a0 - i * 0.075;
        drawGlow(c, i < 3 ? "#ffffff" : "#8fd0ff", e.cx + Math.cos(a) * r, e.cy + Math.sin(a) * r, (20 - i * 0.7) * Math.max(1, e.unit * 0.5), (1 - i / 22) * swell(p));
      }
    }),
  },
  sunFlare: {
    label: "Sun flare", secs: 3.2, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      const u = e.unit, a = swell(p);
      drawGlow(c, "#ffb13c", e.cx, e.cy, 34 * u * (1 + a * 0.35), a * 0.75);
      for (let i = 0; i < 5; i++) {
        const q = clamp((p - i * 0.08) / 0.68), g = swell(q), at = rnd(s, i) * TAU, wide = 0.28 + rnd(s, i + 9) * 0.3, r = 8.5 * u, out = r + (9 + rnd(s, i + 20) * 13) * u * g;
        const pt = (ang: number, d: number) => [e.cx + Math.cos(ang) * d, e.cy + Math.sin(ang) * d] as const;
        const [x0, y0] = pt(at - wide, r), [x1, y1] = pt(at + wide, r), [mx, my] = pt(at - wide * 0.7, out * 1.25), [nx, ny] = pt(at + wide * 0.7, out * 1.25);
        for (const [w, col, al] of [[7, "#ff7a1f", 0.35], [3, "#ffc65c", 0.7], [1.2, "#fff6dc", 0.95]] as const) {
          c.strokeStyle = rgba(col, al * g); c.lineWidth = w; c.lineCap = "round";
          c.beginPath(); c.moveTo(x0, y0); c.bezierCurveTo(mx, my, nx, ny, x1, y1); c.stroke();
        }
      }
    }),
  },
  asteroids: {
    label: "Asteroids passing", secs: 5, layer: "front",
    draw: (c, e, p, s) => {
      const dir = rnd(s, 1) < 0.5 ? 1 : -1;
      for (let i = 0; i < 16; i++) {
        const q = p * 1.5 - rnd(s, i) * 0.5;
        if (q < 0 || q > 1) continue;
        const x = dir > 0 ? -30 + (e.w + 60) * q : e.w + 30 - (e.w + 60) * q, y = e.h * (0.2 + rnd(s, i + 30) * 0.22) + e.h * 0.4 * q + Math.sin(q * 5 + i) * 9, r = 5 + rnd(s, i + 60) * 10, sp = e.t * (0.6 + rnd(s, i + 90) * 1.6);
        const g = c.createLinearGradient(x - r, y - r, x + r, y + r);
        g.addColorStop(0, "#d9c7ae"); g.addColorStop(1, "#4b3d38");
        c.fillStyle = g;
        c.beginPath();
        for (let k = 0; k < 8; k++) { const a = sp + (k / 8) * TAU, rr = r * (0.72 + rnd(s, i * 8 + k + 200) * 0.4); c.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr); }
        c.closePath(); c.fill();
      }
    },
  },
  glint: {
    label: "Planets lighting up", secs: 3.2, layer: "back",
    draw: (c, e, p) => lit(c, () => e.groups.forEach((g, i) => {
      const q = clamp((p - (i / Math.max(1, e.groups.length)) * 0.6) / 0.4), a = swell(q);
      drawGlow(c, g.color, g.x, g.y, (g.r + 12) * (1 + a * 1.9), a * 0.95);
      ring(c, g.x, g.y, (g.r + 6) + 46 * ease(q), 1, g.color, q > 0 ? (1 - q) * 0.7 : 0, 1.8);
    })),
  },
  aurora: {
    label: "Northern lights", secs: 6, layer: "front",
    draw: (c, e, p) => lit(c, () => {
      const R = 75 * e.unit, a = Math.pow(swell(p), 0.8);
      for (let band = 0; band < 2; band++)
        for (let i = 0; i <= 90; i++) {
          const q = i / 90, ang = -Math.PI / 2 + (q - 0.5) * (2 - band * 0.35), wob = Math.sin(q * 11 + e.t * 1.4 + band * 2) * 0.5 + Math.sin(q * 23 - e.t * 0.9) * 0.3;
          const r0 = R * (0.93 - band * 0.09) + wob * 5, hgt = (15 + 13 * (0.5 + 0.5 * Math.sin(q * 17 + e.t * 2 + band))) * e.unit * 0.8, x = e.cx + Math.cos(ang) * r0, y = e.cy + Math.sin(ang) * r0;
          const g = c.createLinearGradient(x, y, x, y - hgt), al = a * swell(q) * (0.24 + 0.17 * Math.sin(q * 40 + e.t * 3));
          g.addColorStop(0, rgba("#4dffb8", 0)); g.addColorStop(0.2, rgba("#4dffb8", al)); g.addColorStop(0.6, rgba("#5ad1ff", al * 0.6)); g.addColorStop(1, rgba("#d06bff", 0));
          c.fillStyle = g; c.fillRect(x, y - hgt, (R * 2) / 84, hgt);
        }
    }),
  },
  moon: {
    label: "The moon passing", secs: 7, layer: "front",
    draw: (c, e, p, s) => {
      const dir = rnd(s, 1) < 0.5 ? 1 : -1, r = 8.5 * e.unit, x = e.cx + dir * (p * 2 - 1) * 135 * e.unit, y = e.cy + (22 - 58 * swell(p) * (rnd(s, 2) < 0.5 ? 0.9 : 0.35)) * e.unit;
      const a = clamp(p * 10) * clamp((1 - p) * 10);
      c.save(); c.globalAlpha = a;
      const g = c.createRadialGradient(x - r * 0.4, y - r * 0.4, r * 0.1, x, y, r);
      g.addColorStop(0, "#fffaf0"); g.addColorStop(0.55, "#cfc4dd"); g.addColorStop(1, "#4d3f6b");
      c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill();
      c.fillStyle = "rgba(90,75,120,.35)";
      for (const [q, w, z] of [[-0.3, 0.1, 0.2], [0.25, -0.3, 0.14], [0.1, 0.4, 0.17], [0.45, 0.15, 0.1]]) { c.beginPath(); c.arc(x + q * r, y + w * r, z * r, 0, TAU); c.fill(); }
      c.restore();
      lit(c, () => drawGlow(c, "#e9dcff", x, y, r * 2.4, a * 0.35));
    },
  },
  cloudBand: {
    label: "Clouds sweeping over", secs: 4.5, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      const R = 74 * e.unit;
      c.beginPath(); c.arc(e.cx, e.cy, R, 0, TAU); c.clip();
      for (let i = 0; i < 26; i++) {
        const q = p * 1.7 - 0.35 - (i % 7) * 0.05, x = e.cx + (q * 2 - 1) * R * 1.2 + Math.sin(i * 3.1) * R * 0.14, y = e.cy + ((i / 26) * 2 - 1) * R * 0.85;
        drawGlow(c, "#ffe3f7", x, y, R * (0.2 + 0.08 * Math.sin(i * 1.7)), 0.38 * swell(p));
      }
    }),
  },
  blink: { label: "Blink", secs: 0.9, layer: "back", face: (f, p) => (f.blink = Math.max(f.blink, clamp(swell(p / 0.42) * 1.5) * (p < 0.42 ? 1 : 0), p > 0.55 ? clamp(swell((p - 0.55) / 0.4) * 1.5) : 0)) },
  ear: { label: "Ear twitch", secs: 0.8, layer: "back", face: (f, p) => (f.ear = Math.max(f.ear, Math.abs(Math.sin(p * Math.PI * 3)) * (1 - p * 0.5))) },
  eyes: { label: "Eyes glowing", secs: 3.6, layer: "back", face: (f, p) => (f.eyes = Math.max(f.eyes, eyeLight(p))),
    draw: (c, e, p) => lit(c, () => {
      // Only a soft light around them: the glow itself is drawn inside the eyes.
      const a = eyeLight(p);
      for (const s of LOGO_EYE_SHAPES) {
        const o = onLogo(e, s.x, s.y);
        drawGlow(c, "#ffb84d", o.x, o.y, s.rx * o.px * (1.9 + a * 0.6), a * 0.42);
      }
    }),
  },
  hat: {
    label: "Sparkle along the hat", secs: 2.4, layer: "front", face: (f, p) => (f.hat = p),
    draw: (c, e, p, s) => lit(c, () => {
      // Little stars light up on the band's edge as the glint passes them, big and small in turn.
      for (let i = 0; i < 9; i++) {
        const q = (i + 0.5) / 9, a = swell((p - 0.08 - q * 0.66) / 0.24);
        if (a <= 0) continue;
        const [x, y] = along(LOGO_BAND_TOP, q), low = i % 3 === 1 ? 30 : 0;
        const o = onLogo(e, x + (rnd(s, i) - 0.5) * 8, y + low), size = (i % 2 ? 9 : 17) * (0.8 + rnd(s, i + 20) * 0.4) * o.px * a;
        drawGlow(c, "#ffe2a0", o.x, o.y, size * 0.9, a * 0.55);
        spikes(c, o.x, o.y, size * 1.5, "#ffe7a3", a);
        drawGlow(c, "#ffffff", o.x, o.y, size * 0.32, a);
      }
    }),
  },
  smoke: {
    label: "Smoke drifting up", secs: 6, layer: "back",
    draw: (c, e, p, s) => lit(c, () => {
      for (let i = 0; i < 22; i++) {
        const q = clamp((p - rnd(s, i) * 0.4) / 0.6), x = e.cx + (rnd(s, i + 30) - 0.5) * 210 * e.unit + Math.sin(q * 4 + i) * 26, y = e.cy + (82 - q * 150) * e.unit;
        drawGlow(c, e.palette.clouds[i % 3], x, y, (22 + 42 * q) * e.unit, swell(q) * 0.24);
      }
    }),
  },
  pulse: {
    label: "Gentle pulse", secs: 3, layer: "back",
    draw: (c, e, p, s) => lit(c, () => {
      const from = someDot(e, s) ?? { x: e.cx, y: e.cy }, at = ease(p) * Math.hypot(e.w, e.h) * 0.6;
      ring(c, from.x, from.y, at, 1, e.palette.glow, (1 - p) * 0.4, 2);
      touch(c, e, (d) => clamp(1 - Math.abs(Math.hypot(d.x - from.x, d.y - from.y) - at) / 46) * (1 - p * 0.6));
    }),
  },
  dust: {
    label: "Floating dust", secs: 5, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      for (let i = 0; i < 54; i++) {
        const a = rnd(s, i) * TAU + p * (1.2 + rnd(s, i + 60)), r = (0.08 + rnd(s, i + 120) * 0.42) * Math.min(e.w, e.h) * (1 + p * 0.3);
        drawGlow(c, i % 3 ? e.palette.glow : "#ffffff", e.w / 2 + Math.cos(a) * r * 1.5, e.h / 2 + Math.sin(a) * r, 3 + rnd(s, i + 180) * 6, swell(p) * (0.3 + 0.5 * rnd(s, i + 240)));
      }
    }),
  },
  sweep: {
    label: "Color sweep", secs: 4, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      const x = -e.w * 0.5 + e.w * 2 * p, g = c.createLinearGradient(x - e.w * 0.32, 0, x + e.w * 0.32, e.h * 0.35), a = swell(p) * 0.34;
      g.addColorStop(0, rgba(e.palette.clouds[0], 0)); g.addColorStop(0.35, rgba(e.palette.clouds[0], a)); g.addColorStop(0.65, rgba(e.palette.clouds[1], a)); g.addColorStop(1, rgba(e.palette.clouds[2], 0));
      c.fillStyle = g; c.fillRect(0, 0, e.w, e.h);
    }),
  },
  rings: {
    label: "Rings lighting up", secs: 2.8, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      e.rings.forEach((r, i) => ring(c, e.cx, e.cy, r.r * e.unit, r.squash, e.palette.glow, swell((p - i * 0.17) / 0.4) * 0.9, 5));
      const far = Math.max(30, ...e.rings.map((r) => r.r));
      touch(c, e, (s) => clamp(1 - Math.abs(dist(s, e) - p * far * 1.25) / (far * 0.14)));
    }),
  },
  sparks: {
    label: "Light running along the links", secs: 2.8, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      const from = e.focus ?? e.ids[Math.floor(rnd(s, 1) * e.ids.length)];
      if (from) run(c, e, from, p, 40);
    }),
  },
  blobs: {
    label: "Groups breathing", secs: 3.4, layer: "back",
    draw: (c, e, p) => lit(c, () => e.groups.forEach((g, i) => {
      const a = swell((p - (i / Math.max(1, e.groups.length)) * 0.55) / 0.45);
      drawGlow(c, g.color, g.x, g.y, g.r * (1.35 + a * 0.45), a * 0.75);
      ring(c, g.x, g.y, g.r * (1.02 + a * 0.12), 1, g.color, a * 0.8, 2);
    })),
  },
  hop: {
    label: "Sparks jumping between groups", secs: 3, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      const n = e.groups.length;
      if (n < 2) return;
      for (let i = 0; i < 6; i++) {
        const a = e.groups[Math.floor(rnd(s, i) * n)], b = e.groups[(e.groups.indexOf(a) + 1 + Math.floor(rnd(s, i + 9) * (n - 1))) % n], q = clamp((p - i * 0.09) / 0.55);
        if (q <= 0 || q >= 1) continue;
        for (let k = 0; k < 14; k++) {
          const z = q - k * 0.014;
          if (z < 0) break;
          const lift = Math.sin(z * Math.PI) * Math.hypot(b.x - a.x, b.y - a.y) * 0.3;
          drawGlow(c, k ? a.color : "#ffffff", a.x + (b.x - a.x) * z, a.y + (b.y - a.y) * z - lift, 11 - k * 0.6, (1 - k / 14) * swell(q) * 1.2);
        }
      }
    }),
  },
  scan: {
    label: "Light passing through time", secs: 3.6, layer: "back",
    draw: (c, e, p) => lit(c, () => {
      const x = -60 + (e.w + 120) * p, g = c.createLinearGradient(x - 130, 0, x + 24, 0);
      g.addColorStop(0, rgba(e.palette.glow, 0)); g.addColorStop(0.85, rgba(e.palette.glow, 0.24)); g.addColorStop(1, rgba(e.palette.glow, 0));
      c.fillStyle = g; c.fillRect(x - 130, 0, 154, e.h);
      touch(c, e, (s) => (s.x <= x ? clamp(1 - (x - s.x) / 130) : clamp(1 - (s.x - x) / 16)));
    }),
  },
  sparkle: {
    label: "Dots sparkling", secs: 2.8, layer: "front",
    draw: (c, e, p, s) => lit(c, () => {
      for (let i = 0; i < 24; i++) {
        const d = someDot(e, s, i), a = swell((p - rnd(s, i + 50) * 0.65) / 0.35);
        if (d && a > 0) (drawGlow(c, d.color, d.x, d.y, 26 * a, a), spikes(c, d.x, d.y, 24 * a, d.color, a));
      }
    }),
  },
  // ---- Real things that happen in the project ----
  memory: {
    label: "A memory saved", secs: 2.4, layer: "front",
    draw: (c, e, p, s, node) => lit(c, () => {
      const d = (node && e.at(node)) || someDot(e, s);
      if (!d) return;
      const x0 = e.w * (d.x > e.w / 2 ? 0.04 : 0.96), y0 = -20, mx = (x0 + d.x) / 2, my = Math.min(y0, d.y) + e.h * 0.05, fly = clamp(p / 0.6);
      const on = (q: number) => ({ x: (1 - q) * (1 - q) * x0 + 2 * (1 - q) * q * mx + q * q * d.x, y: (1 - q) * (1 - q) * y0 + 2 * (1 - q) * q * my + q * q * d.y });
      if (p < 0.64)
        for (let i = 24; i >= 0; i--) {
          const q = fly * fly * (3 - 2 * fly) - i * 0.011;
          if (q > 0) { const o = on(q); drawGlow(c, i ? d.color : "#ffffff", o.x, o.y, i ? 11 - i * 0.35 : 18, 1 - i / 25); }
        }
      if (p > 0.56) {
        const q = (p - 0.56) / 0.44;
        drawGlow(c, d.color, d.x, d.y, 26 + 50 * swell(q), swell(q));
        ring(c, d.x, d.y, 6 + 52 * ease(q), 1, d.color, (1 - q) * 0.9, 2.5);
        spikes(c, d.x, d.y, 46 * (1 - q), d.color, 1 - q);
      }
    }),
  },
  task: {
    label: "A task finished", secs: 2.4, layer: "front",
    draw: (c, e, p, s, node) => lit(c, () => {
      const d = (node && e.at(node)) || someDot(e, s);
      if (!d) return;
      drawGlow(c, "#ffffff", d.x, d.y, 60 * (1 - p), (1 - p) * (p < 0.3 ? 1 : 0.4));
      for (let k = 0; k < 2; k++)
        for (let i = 0; i < 34; i++) {
          const q = clamp((p - k * 0.18) / (1 - k * 0.18));
          if (q <= 0) continue;
          const a = (i / 34) * TAU + rnd(s, i + k * 50) * 0.3, far = (k ? 58 : 98) * (0.65 + rnd(s, i + 100 + k * 50) * 0.5) * ease(q), x = d.x + Math.cos(a) * far, y = d.y + Math.sin(a) * far + 46 * q * q;
          const col = ["#34d399", "#facc15", "#ffffff", "#a78bfa", "#60a5fa"][i % 5];
          streak(c, x - Math.cos(a) * 14 * (1 - q), y - Math.sin(a) * 14 * (1 - q), x, y, 1.8, col, 1 - q);
          drawGlow(c, col, x, y, 7, (1 - q) * (0.7 + 0.3 * Math.sin(e.t * 30 + i)));
        }
    }),
  },
  working: {
    label: "An agent working", secs: 3.4, layer: "front",
    draw: (c, e, p, s, node) => lit(c, () => {
      const id = node && e.at(node) ? node : e.ids[Math.floor(rnd(s, 1) * e.ids.length)];
      if (id) busy(c, e, id, swell(p) ** 0.4);
    }),
  },
  bug: {
    label: "A bug found", secs: 2, layer: "front",
    draw: (c, e, p, s, node) => {
      const d = (node && e.at(node)) || someDot(e, s);
      const a = Math.abs(Math.sin(p * Math.PI * 3)) * (1 - p);
      lit(c, () => {
        const g = c.createRadialGradient(e.w / 2, e.h / 2, Math.min(e.w, e.h) * 0.35, e.w / 2, e.h / 2, Math.hypot(e.w, e.h) * 0.55);
        g.addColorStop(0, "rgba(255,40,60,0)"); g.addColorStop(1, `rgba(255,40,60,${(a * 0.4).toFixed(3)})`);
        c.fillStyle = g; c.fillRect(0, 0, e.w, e.h);
        if (!d) return;
        drawGlow(c, "#ff3b52", d.x, d.y, 78, a);
        for (let i = 0; i < 3; i++) { const q = clamp(p * 1.5 - i * 0.22); ring(c, d.x, d.y, 8 + 62 * q, 1, "#ff5c70", q > 0 ? (1 - q) * 0.95 : 0, 2.5); }
      });
    },
  },
} satisfies Record<string, Omit<Effect, "id">>;

/** Lights moving out along a dot's links. */
function run(c: Ctx, e: Env, id: string, p: number, max: number) {
  const from = e.at(id);
  if (!from) return;
  drawGlow(c, from.color, from.x, from.y, from.r * 3 + 30 * swell(p), swell(p));
  e.links(id).slice(0, max).forEach((to, i) => {
    const d = e.at(to), q = clamp((p - (i % 5) * 0.05) / 0.72);
    if (!d || q <= 0 || q >= 1) return;
    for (let k = 0; k < 7; k++) { const z = Math.max(0, q - k * 0.025); drawGlow(c, k ? from.color : "#ffffff", from.x + (d.x - from.x) * z, from.y + (d.y - from.y) * z, 8 - k * 0.8, 1 - k / 7); }
    if (q > 0.85) drawGlow(c, d.color, d.x, d.y, 24, swell((q - 0.85) / 0.15));
  });
}
/** An agent at work: its dot pulses and light runs along its links, for as long as it works. */
export function busy(c: Ctx, e: Env, id: string, strength = 1) {
  const s = e.at(id);
  if (!s) return;
  const beat = 0.5 + 0.5 * Math.sin(e.t * 4);
  drawGlow(c, s.color, s.x, s.y, s.r * 2.6 + 22 + beat * 13, (0.5 + beat * 0.4) * strength);
  const q = (e.t * 0.55) % 1;
  ring(c, s.x, s.y, s.r + 5 + 30 * q, 1, s.color, (1 - q) * 0.75 * strength, 2);
  e.links(id).slice(0, 14).forEach((to, i) => {
    const d = e.at(to), z = (e.t * 0.42 + i * 0.173) % 1;
    if (d) drawGlow(c, i % 2 ? s.color : "#ffffff", s.x + (d.x - s.x) * z, s.y + (d.y - s.y) * z, 7, swell(z) * strength);
  });
}

export type EffectId = keyof typeof FX;
export const EFFECTS = Object.fromEntries(Object.entries(FX).map(([id, f]) => [id, { id, ...f }])) as unknown as Record<EffectId, Effect>;

const STYLE_FX: Record<Style, EffectId[]> = {
  logo: ["blink", "ear", "eyes", "hat", "smoke", "shootingStar"],
  galaxy: ["shootingStar", "meteors", "comet", "starFlare", "wave"],
  blackhole: ["beams", "pulledStar", "ripple", "ringFlare", "shootingStar"],
  solar: ["sunFlare", "comet", "asteroids", "glint", "shootingStar"],
  planet: ["aurora", "moon", "cloudBand", "shootingStar"],
  clean: ["pulse", "dust", "sweep", "shootingStar"],
};
const MODE_FX: Record<Exclude<Mode, "global">, EffectId[]> = {
  focus: ["rings", "sparks", "starFlare", "shootingStar"],
  cluster: ["blobs", "hop", "sweep", "shootingStar"],
  timeline: ["scan", "sparkle", "sweep", "shootingStar"],
};
export const REAL_FX: EffectId[] = ["memory", "task", "working", "bug"];
/** The random animations of what's on screen (Focus without a chosen dot shows the style itself). */
export const ambientFx = (mode: Mode, style: Style, focused = true): EffectId[] => (mode === "global" || (mode === "focus" && !focused) ? STYLE_FX[style] : MODE_FX[mode]);

interface Playing { fx: Effect; start: number; seed: number; node?: string }
export interface Caption { label: string; step: number; of: number }

/** Decides what plays when: now and then something random, real events at once, and the Test button. */
export class Director {
  playing: Playing[] = [];
  /** Agents at work right now (their dots). */
  working = new Set<string>();
  private pool: EffectId[] = [];
  private next = 0;
  private lastId: EffectId | null = null;
  private n = 1;
  private queue: { id: EffectId; node?: string }[] = [];
  private total = 0;
  private queueAt = 0;
  onCaption: (c: Caption | null) => void = () => {};

  setPool(pool: EffectId[]) {
    if (pool.join() === this.pool.join()) return;
    this.pool = pool;
    this.next = 0;
    this.stopTest();
    this.playing = [];
  }
  play(id: EffectId, now: number, node?: string) {
    this.playing.push({ fx: EFFECTS[id], start: now, seed: ++this.n + Math.floor(Math.random() * 1e6), node });
  }
  /** Every animation of this graph, one after the other, then the ones for real events. */
  test(now: number, dots: Partial<Record<EffectId, string>> = {}) {
    this.playing = [];
    this.queue = [...this.pool, ...REAL_FX].map((id) => ({ id, node: dots[id] }));
    this.total = this.queue.length;
    this.queueAt = now;
  }
  get testing() {
    return this.total > 0;
  }
  stopTest() {
    if (!this.total) return;
    this.queue = [];
    this.total = 0;
    this.playing = [];
    this.onCaption(null);
  }
  /** Moves things along. Returns true while anything is playing. */
  tick(now: number, motion: Motion): boolean {
    this.playing = this.playing.filter((x) => now - x.start < x.fx.secs);
    if (this.total) {
      if (now >= this.queueAt) {
        const q = this.queue.shift();
        if (!q) this.stopTest();
        else {
          this.play(q.id, now, q.node);
          this.queueAt = now + EFFECTS[q.id].secs + 0.25;
          this.onCaption({ label: EFFECTS[q.id].label, step: this.total - this.queue.length, of: this.total });
        }
      }
    } else if (motion !== "off" && this.pool.length) {
      const wait = () => (motion === "full" ? 10 + Math.random() * 20 : 28 + Math.random() * 32);
      if (!this.next) this.next = now + (motion === "full" ? 4 : 12);
      else if (now >= this.next) {
        const options = this.pool.filter((x) => x !== this.lastId);
        const id = options[Math.floor(Math.random() * options.length)] ?? this.pool[0];
        this.lastId = id;
        this.play(id, now);
        this.next = now + EFFECTS[id].secs + wait();
      }
    }
    return this.playing.length > 0 || this.working.size > 0;
  }
  face(now: number): Face {
    const f: Face = { blink: 0, ear: 0, eyes: 0, hat: 0 };
    for (const x of this.playing) x.fx.face?.(f, (now - x.start) / x.fx.secs, x.seed);
    return f;
  }
  draw(c: Ctx, e: Env, now: number, layer: "back" | "front" | "both") {
    for (const x of this.playing) if (x.fx.draw && (layer === "both" || x.fx.layer === layer)) {
      c.save();
      x.fx.draw(c, e, clamp((now - x.start) / x.fx.secs), x.seed, x.node);
      c.restore();
    }
    if (layer !== "back") lit(c, () => this.working.forEach((id) => busy(c, e, id)));
  }
}

/** What really changed between two loads of the graph, so it can be shown. */
export function realEvents(before: Map<string, { type: string; status?: string }>, after: { id: string; type: string; meta: Record<string, unknown> }[]): { id: EffectId; node: string }[] {
  const out: { id: EffectId; node: string }[] = [];
  for (const n of after) {
    const was = before.get(n.id), status = n.meta.status as string | undefined;
    if (!was) {
      if (n.type === "bug") out.push({ id: "bug", node: n.id });
      else if (["memory", "decision", "solution", "documentation", "test", "lesson", "example"].includes(n.type)) out.push({ id: "memory", node: n.id });
    } else if (n.type === "task" && status === "completed" && was.status !== "completed") out.push({ id: "task", node: n.id });
  }
  return out.slice(0, 6); // a big import isn't a fireworks show
}
