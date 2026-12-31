// The backgrounds' building blocks: soft space clouds, stars, glow sprites and the raccoon drawing.
import logoUrl from "../assets/logo-512.png";
import type { Palette, Quality } from "./look";
import { hexRgb, rgba } from "./look";
import { hash } from "./layouts";
import { LOGO_BAND_LOW, LOGO_BAND_TOP, LOGO_EYES, LOGO_EYE_SHAPES } from "./logoPoints";

export const canvas = (w: number, h: number) => {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
};

// ---------------- Clouds ----------------

const PERM = (() => {
  const p = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(hash("clouds", i) * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  return Uint8Array.from([...p, ...p]);
})();
const fade = (t: number) => t * t * (3 - 2 * t);
/** Smooth random values in space, 0 to 1. */
export function noise(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const u = fade(x - xi), v = fade(y - yi), w = fade(z - zi);
  const at = (a: number, b: number, c: number) => PERM[PERM[PERM[(xi + a) & 255] + ((yi + b) & 255)] + ((zi + c) & 255)] / 255;
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  return l(l(l(at(0, 0, 0), at(1, 0, 0), u), l(at(0, 1, 0), at(1, 1, 0), u), v), l(l(at(0, 0, 1), at(1, 0, 1), u), l(at(0, 1, 1), at(1, 1, 1), u), v), w);
}
export function fbm(x: number, y: number, z: number, octaves: number): number {
  let sum = 0, amp = 0.5, total = 0;
  for (let i = 0; i < octaves; i++) {
    sum += noise(x, y, z) * amp;
    total += amp;
    amp *= 0.5;
    x = x * 2.03 + 11.3; y = y * 2.03 + 4.7; z = z * 2.03 + 7.9;
  }
  return sum / total;
}

const baked = new Map<string, HTMLCanvasElement>();
/**
 * A picture of space clouds in the palette's colours. It's made once and then only moved around.
 * sphere = wraps around a ball without a seam (the 3D sky); otherwise see-through clouds for flat graphs.
 */
export function clouds(p: Palette, sphere: boolean, strength = 1, seed = 0): HTMLCanvasElement {
  const key = JSON.stringify([p.top, p.bottom, p.clouds, sphere, strength, seed]);
  const had = baked.get(key);
  if (had) return had;
  const W = sphere ? 768 : 420, H = sphere ? 384 : 280;
  const c = canvas(W, H), ctx = c.getContext("2d")!, img = ctx.createImageData(W, H), px = img.data;
  const cols = p.clouds.map(hexRgb), top = hexRgb(p.top), bottom = hexRgb(p.bottom);
  for (let j = 0; j < H; j++) {
    const th = (j / (H - 1)) * Math.PI;
    for (let i = 0; i < W; i++) {
      let x: number, y: number, z: number;
      if (sphere) {
        const ph = (i / W) * 2 * Math.PI;
        x = Math.sin(th) * Math.cos(ph) * 1.7 + 5; y = Math.cos(th) * 1.7 + 5; z = Math.sin(th) * Math.sin(ph) * 1.7 + 5;
      } else (x = (i / W) * 4.2 + seed * 9), (y = (j / H) * 2.8 + seed * 5), (z = seed * 3.7);
      const warp = fbm(x + 3.1, y + 1.7, z, 3) * 1.6;
      const a = fbm(x + warp, y + warp * 0.6, z, 5), b = fbm(x * 0.8 - warp + 20, y * 0.8 + 9, z + 4, 4);
      // Only the thick parts show, with dark lanes between them.
      const dens = Math.pow(Math.max(0, Math.min(1, (a - 0.4) * 3.1)), 1.5) * strength;
      const m = Math.max(0, Math.min(1, (b - 0.32) * 2.9));
      const k = (j * W + i) * 4;
      for (let q = 0; q < 3; q++) {
        const two = m < 0.5 ? cols[0][q] + (cols[1][q] - cols[0][q]) * m * 2 : cols[1][q] + (cols[2][q] - cols[1][q]) * (m - 0.5) * 2;
        const base = top[q] + (bottom[q] - top[q]) * (j / H);
        px[k + q] = sphere ? Math.min(255, base + (two - base) * Math.min(0.85, dens * 0.75)) : two;
      }
      px[k + 3] = sphere ? 255 : Math.min(210, dens * 175);
    }
  }
  ctx.putImageData(img, 0, 0);
  if (baked.size > 12) baked.delete(baked.keys().next().value!);
  baked.set(key, c);
  return c;
}

// ---------------- Glow ----------------

const glows = new Map<string, HTMLCanvasElement>();
/** A soft round light in one colour. */
export function glow(color: string): HTMLCanvasElement {
  let c = glows.get(color);
  if (c) return c;
  c = canvas(64, 64);
  const ctx = c.getContext("2d")!, g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, rgba(color, 0.95));
  g.addColorStop(0.18, rgba(color, 0.55));
  g.addColorStop(0.45, rgba(color, 0.16));
  g.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  if (glows.size > 200) glows.clear();
  glows.set(color, c);
  return c;
}
export function drawGlow(ctx: CanvasRenderingContext2D, color: string, x: number, y: number, r: number, alpha: number) {
  if (alpha <= 0.004 || r <= 0) return;
  ctx.globalAlpha = Math.min(1, alpha);
  ctx.drawImage(glow(color), x - r, y - r, r * 2, r * 2);
  ctx.globalAlpha = 1;
}

export interface Star { x: number; y: number; r: number; phase: number; speed: number; depth: number; color: string }
const STAR_COLORS = ["#ffffff", "#cfd8ff", "#ffe9c9", "#e4c9ff", "#bfe6ff"];
export const STAR_COUNT: Record<Quality, number> = { low: 90, medium: 200, high: 380 };
export function stars(n: number): Star[] {
  return Array.from({ length: n }, (_, i) => {
    const big = hash("star", i * 7 + 2);
    return { x: hash("star", i * 7), y: hash("star", i * 7 + 1), r: 0.45 + Math.pow(big, 6) * 1.7, phase: hash("star", i * 7 + 3) * 6.28, speed: 0.5 + hash("star", i * 7 + 4) * 1.8, depth: 0.15 + hash("star", i * 7 + 5) * 0.6, color: STAR_COLORS[Math.floor(hash("star", i * 7 + 6) * STAR_COLORS.length)] };
  });
}

// ---------------- The raccoon ----------------

/** What the raccoon is doing right now, each 0 (not at all) to 1. */
export interface Face { blink: number; ear: number; eyes: number; hat: number }
/** The dim logo comes forward a little while its face is doing something. */
export const lively = (f: Face) => Math.max(f.blink, f.ear, f.eyes, f.hat > 0 && f.hat < 1 ? Math.sin(f.hat * Math.PI) : 0);
const RIGHT_EAR: [number, number][] = [[392, 214], [398, 190], [430, 178], [462, 176], [474, 205], [462, 250], [446, 282], [425, 268], [404, 254]];

/**
 * The logo drawn in soft lavender tones, so its black lines still show on a dark sky. It can blink,
 * twitch an ear, light up its eyes and glint along the hat.
 */
export class Raccoon {
  readonly canvas = canvas(512, 512);
  ready = false;
  private base: HTMLCanvasElement | null = null;
  private ear: HTMLCanvasElement | null = null;
  /** The whites of the eyes in gold, for when they light up. */
  private gold: HTMLCanvasElement | null = null;
  private last = "";
  private onReady: (() => void)[] = [];
  constructor() {
    const img = new Image();
    img.onload = () => {
      const c = canvas(512, 512), x = c.getContext("2d", { willReadFrequently: true })!;
      x.drawImage(img, 0, 0, 512, 512);
      const d = x.getImageData(0, 0, 512, 512), p = d.data, lit = x.createImageData(512, 512);
      for (let i = 0; i < p.length; i += 4) {
        const l = Math.pow((p[i] + p[i + 1] + p[i + 2]) / 765, 0.85);
        const px = (i / 4) % 512, py = Math.floor(i / 2048);
        const eye = LOGO_EYE_SHAPES.find((e) => ((px - e.x) / e.rx) ** 2 + ((py - e.y) / e.ry) ** 2 < 1);
        if (eye && l > 0.35) {
          const out = Math.min(1, Math.hypot(px - eye.x, py - eye.y) / eye.rx); // paler by the pupil, deeper at the edge
          lit.data.set([255, 236 - out * 46, 150 - out * 92, Math.min(1, (l - 0.35) / 0.3) * p[i + 3]], i);
        }
        p[i] = 62 + l * 180; p[i + 1] = 46 + l * 186; p[i + 2] = 118 + l * 137;
      }
      this.gold = canvas(512, 512);
      this.gold.getContext("2d")!.putImageData(lit, 0, 0);
      x.putImageData(d, 0, 0);
      // The ear on the right on its own, so it can move.
      const path = (q: CanvasRenderingContext2D) => { q.beginPath(); RIGHT_EAR.forEach(([a, b], i) => (i ? q.lineTo(a, b) : q.moveTo(a, b))); q.closePath(); };
      this.ear = canvas(512, 512);
      const e = this.ear.getContext("2d")!;
      path(e); e.clip(); e.drawImage(c, 0, 0);
      this.base = c;
      this.ready = true;
      this.draw({ blink: 0, ear: 0, eyes: 0, hat: 0 });
      this.onReady.forEach((f) => f());
    };
    img.src = logoUrl;
  }
  whenReady(f: () => void) {
    if (this.ready) f();
    else this.onReady.push(f);
  }
  /** Redraws only when something changed. Returns whether it did. */
  draw(f: Face): boolean {
    if (!this.base || !this.ear) return false;
    const key = [f.blink, f.ear, f.eyes, f.hat].map((v) => v.toFixed(2)).join();
    if (key === this.last) return false;
    this.last = key;
    const c = this.canvas.getContext("2d")!;
    c.globalCompositeOperation = "source-over";
    c.clearRect(0, 0, 512, 512);
    c.drawImage(this.base, 0, 0);
    if (f.ear > 0.01) {
      c.save();
      c.globalCompositeOperation = "destination-out";
      c.beginPath(); RIGHT_EAR.forEach(([a, b], i) => (i ? c.lineTo(a, b) : c.moveTo(a, b))); c.closePath(); c.fill();
      c.globalCompositeOperation = "source-over";
      c.translate(412, 262); c.rotate(f.ear * 0.16); c.translate(-412, -262);
      c.drawImage(this.ear, 0, 0);
      c.restore();
    }
    for (const [i, [x, y]] of LOGO_EYES.entries()) {
      const rx = i ? 25 : 31, ry = i ? 27 : 29;
      if (f.blink > 0.01) {
        // The lid comes down over the eye, in the colour of the fur around it.
        c.save();
        c.beginPath(); c.ellipse(x - (i ? 0 : 3), y + 1, rx, ry, 0.1, 0, 7); c.clip();
        c.fillStyle = "#4a3a7a";
        c.fillRect(x - 40, y - ry - 2, 80, (ry * 2 + 4) * f.blink);
        c.strokeStyle = "#c9bdf2"; c.lineWidth = 3;
        const ly = y - ry + ry * 2 * f.blink - 3;
        c.beginPath(); c.moveTo(x - rx, ly - 4); c.quadraticCurveTo(x, ly + 7, x + rx, ly - 4); c.stroke();
        c.restore();
      } else if (f.eyes > 0.01) {
        // The whites turn to gold light; the pupils stay dark.
        const e = LOGO_EYE_SHAPES[i], box = [e.x - e.rx, e.y - e.ry, e.rx * 2, e.ry * 2] as const;
        c.save();
        c.globalAlpha = f.eyes;
        c.drawImage(this.gold!, ...box, ...box);
        c.globalCompositeOperation = "lighter";
        c.globalAlpha = f.eyes * 0.35;
        c.drawImage(this.gold!, ...box, ...box);
        c.restore();
      }
    }
    if (f.hat > 0.01 && f.hat < 1) {
      // A slanted glint running along the hat band.
      c.save();
      c.globalCompositeOperation = "source-atop";
      const x = 140 + f.hat * 290, g = c.createLinearGradient(x - 34, 190, x + 34, 208);
      g.addColorStop(0, "rgba(255,240,200,0)"); g.addColorStop(0.42, "rgba(255,240,200,.35)"); g.addColorStop(0.5, "rgba(255,250,232,.95)"); g.addColorStop(0.58, "rgba(255,240,200,.35)"); g.addColorStop(1, "rgba(255,240,200,0)");
      c.beginPath(); [...LOGO_BAND_TOP, ...[...LOGO_BAND_LOW].reverse()].forEach(([a, b], i) => (i ? c.lineTo(a, b) : c.moveTo(a, b))); c.closePath(); c.clip();
      c.fillStyle = g; c.fillRect(140, 140, 270, 120);
      c.restore();
    }
    return true;
  }
}
let shared: Raccoon | null = null;
export const raccoon = () => (shared ??= new Raccoon());
