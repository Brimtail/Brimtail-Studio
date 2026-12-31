// The moving picture behind a flat graph: sky, clouds, stars, and what belongs to the style itself
// (the raccoon, the black hole, the sun and planets, the globe), lined up with the dots.
import type { GraphLook, Mode, Palette } from "./look";
import { mix, rgba } from "./look";
import { BLACKHOLE_TILT, GLOBE_R, GOLDEN, type Layout, hash } from "./layouts";
import { LOGO_WEB, LOGO_WEB_LINES } from "./logoPoints";
import type { Director, Env } from "./effects";
import { type Star, STAR_COUNT, canvas, clouds, drawGlow, lively, raccoon, stars } from "./sky";

const TAU = Math.PI * 2;
type Ctx = CanvasRenderingContext2D;

let galaxyArt: HTMLCanvasElement | null = null;
/** The hazy spiral behind the galaxy's dots. */
function spiral(p: Palette, arms: number): HTMLCanvasElement {
  const key = `${p.clouds.join()}${arms}`;
  if (galaxyArt && galaxyArt.dataset.key === key) return galaxyArt;
  const c = canvas(900, 900), x = c.getContext("2d")!;
  x.globalCompositeOperation = "lighter";
  for (let i = 0; i < 4200; i++) {
    const t = hash("g", i), r = 8 + 104 * Math.sqrt(t), arm = i % arms, off = (hash("g", i + 9000) - 0.5) * (hash("g", i + 5000) + 0.25) * (TAU / arms) * 0.95, a = (arm / arms) * TAU + r * 0.028 + off;
    const X = 450 + Math.cos(a) * r * 3.8, Y = 450 - Math.sin(a) * r * 3.8, big = i % 6 === 0;
    drawGlow(x, i % 5 === 0 ? "#ffffff" : p.clouds[i % 3], X, Y, big ? 40 + 26 * hash("g", i + 100) : 3 + 3 * hash("g", i + 200), big ? 0.065 : 0.5 * (1 - t * 0.55));
  }
  c.dataset.key = key;
  return (galaxyArt = c);
}
let discArt: HTMLCanvasElement | null = null;
/** The black hole's glowing disc, seen from above; it's turned a little every frame. */
export function disc(p: Palette): HTMLCanvasElement {
  const key = p.clouds.join();
  if (discArt && discArt.dataset.key === key) return discArt;
  const c = canvas(900, 900), x = c.getContext("2d")!;
  x.globalCompositeOperation = "lighter";
  const g = x.createRadialGradient(450, 450, 60, 450, 450, 445);
  g.addColorStop(0, rgba(p.glow, 0)); g.addColorStop(0.09, rgba("#fff2d8", 0.75)); g.addColorStop(0.2, rgba(p.glow, 0.42)); g.addColorStop(0.5, rgba(p.clouds[0], 0.17)); g.addColorStop(1, rgba(p.clouds[1], 0));
  x.fillStyle = g; x.fillRect(0, 0, 900, 900);
  x.lineCap = "round";
  for (let i = 0; i < 620; i++) {
    const r = 82 + 350 * Math.pow(hash("d", i), 1.5), a = hash("d", i + 1000) * TAU, len = 0.15 + hash("d", i + 2000) * 0.95, near = 1 - (r - 82) / 350;
    x.strokeStyle = rgba(near > 0.75 ? "#fff0d0" : i % 3 ? p.glow : p.clouds[i % 2], 0.04 + near * 0.17);
    x.lineWidth = 1 + hash("d", i + 3000) * 4.5;
    x.beginPath(); x.arc(450, 450, r, a, a + len); x.stroke();
  }
  c.dataset.key = key;
  return (discArt = c);
}

export interface FlatScene {
  mode: Mode;
  /** The style's own picture shows (Global, and Focus before a dot is picked). */
  art: boolean;
  look: GraphLook;
  palette: Palette;
  layout: Layout;
}

export class Backdrop {
  private sky: Star[] = [];
  constructor(private director: Director) {}

  /** Paints one frame. t = seconds. glowing = the dots get their halo. */
  draw(c: Ctx, e: Env, s: FlatScene, now: number, halo: { x: number; y: number; r: number; color: string; phase: number }[], links: Map<string, number[]> = new Map()) {
    const { w, h, t } = e, { palette: p, look } = s, still = look.motion === "off" && !this.director.testing;
    const T = still ? 40 : look.motion === "calm" ? t * 0.5 : t;
    const n = STAR_COUNT[look.quality];
    if (this.sky.length !== n) this.sky = stars(n);
    // Sky
    const g = c.createLinearGradient(0, 0, w * 0.25, h);
    g.addColorStop(0, p.top); g.addColorStop(0.55, mix(p.top, p.bottom, 0.6)); g.addColorStop(1, p.bottom);
    c.globalAlpha = 1;
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);
    // The camera moves the sky a little, so it feels far away.
    const ox = (e.cx - w / 2) * 0.06, oy = (e.cy - h / 2) * 0.06;
    const layer = (img: HTMLCanvasElement, a: number, scale: number, sx: number, sy: number, turn: number) => {
      const W = Math.max(w, h * 1.5) * scale, H = Math.max(h, w / 1.5) * scale;
      c.save(); c.globalAlpha = a; c.translate(w / 2 + ox + sx, h / 2 + oy + sy); c.rotate(turn); c.drawImage(img, -W / 2, -H / 2, W, H); c.restore();
    };
    const thick = s.mode === "timeline" ? 0.55 : s.art && look.style === "clean" ? 0.75 : 1;
    layer(clouds(p, false, 1, 1), 0.62 * thick, 1.5, Math.sin(T * 0.021) * w * 0.07, Math.cos(T * 0.017) * h * 0.05, Math.sin(T * 0.008) * 0.12);
    if (look.quality !== "low") layer(clouds(p, false, 0.9, 2), 0.42 * thick, 1.8, Math.cos(T * 0.026) * w * 0.09, Math.sin(T * 0.021) * h * 0.08, Math.cos(T * 0.006) * 0.2 + 0.3);
    // Stars
    for (const z of this.sky) {
      const a = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(T * z.speed + z.phase), 2);
      const x = (((z.x * w + ox * z.depth * 3 + T * z.depth * 0.7) % w) + w) % w, y = (((z.y * h + oy * z.depth * 3) % h) + h) % h;
      c.globalAlpha = a * (z.r > 1.3 ? 1 : 0.8);
      c.fillStyle = z.color;
      if (z.r > 1.5) drawGlow(c, z.color, x, y, z.r * 5, a * 0.6);
      c.beginPath(); c.arc(x, y, z.r, 0, TAU); c.fill();
    }
    c.globalAlpha = 1;
    c.save();
    if (s.art) this.style(c, e, s, T, now);
    else if (s.mode === "focus") this.focus(c, e, T);
    else if (s.mode === "cluster") this.cluster(c, e, s, T);
    else if (s.mode === "timeline") this.timeline(c, e, s);
    c.restore();
    this.director.draw(c, e, now, "back");
    c.save();
    c.globalCompositeOperation = "lighter";
    // Links as thin threads of light, one stroke per colour.
    c.lineWidth = 1;
    for (const [color, l] of links) {
      c.strokeStyle = rgba(color, l.length > 1200 ? 0.13 : 0.2);
      c.beginPath();
      for (let i = 0; i < l.length; i += 4) { c.moveTo(l[i], l[i + 1]); c.lineTo(l[i + 2], l[i + 3]); }
      c.stroke();
    }
    // A soft light around every dot, breathing slowly.
    for (const d of halo) drawGlow(c, d.color, d.x, d.y, d.r * 2.5 + 5, still ? 0.45 : 0.4 + 0.2 * Math.sin(T * 1.3 + d.phase));
    c.restore();
  }

  private style(c: Ctx, e: Env, s: FlatScene, T: number, now: number) {
    const u = e.unit, p = s.palette, { cx, cy } = e;
    switch (s.look.style) {
      case "logo": {
        const r = raccoon(), b = s.look.logo_brightness / 100;
        const face = this.director.face(now);
        r.draw(face);
        c.globalCompositeOperation = "lighter";
        drawGlow(c, p.clouds[0], cx, cy - 6 * u, 130 * u, 0.32);
        c.globalCompositeOperation = "source-over";
        c.globalAlpha = Math.min(1, 0.06 + b * 0.8 + 0.3 * lively(face));
        const tl = e.world(-100, (268 / 256) * 100);
        c.drawImage(r.canvas, tl.x, tl.y, 200 * u, 200 * u);
        c.globalAlpha = 1;
        // Its outline as a faint web.
        const at = (i: number) => [tl.x + (LOGO_WEB[i * 2] / 512) * 200 * u, tl.y + (LOGO_WEB[i * 2 + 1] / 512) * 200 * u] as const;
        c.strokeStyle = rgba(p.line, 0.16 + b * 0.28);
        c.lineWidth = Math.max(0.6, Math.min(1.4, u * 0.2));
        c.beginPath();
        for (let i = 0; i < LOGO_WEB_LINES.length; i += 2) { c.moveTo(...at(LOGO_WEB_LINES[i])); c.lineTo(...at(LOGO_WEB_LINES[i + 1])); }
        c.stroke();
        c.fillStyle = rgba(p.glow, 0.24 + b * 0.35);
        for (let i = 0; i < LOGO_WEB.length / 2; i++) {
          const [x, y] = at(i), k = 0.9 + 0.5 * Math.sin(T * 0.9 + i * 1.7);
          c.fillRect(x - k, y - k, k * 2, k * 2);
        }
        break;
      }
      case "galaxy": {
        c.globalCompositeOperation = "lighter";
        c.save(); c.translate(cx, cy); c.scale(1, 0.8);
        c.globalAlpha = 0.8 + 0.12 * Math.sin(T * 0.4);
        const R = (450 / 3.8) * u;
        c.drawImage(spiral(p, Math.max(2, e.groups.length)), -R, -R, R * 2, R * 2);
        c.restore();
        const k = 1 + 0.06 * Math.sin(T * 0.8);
        drawGlow(c, p.clouds[1], cx, cy, 52 * u * k, 0.6); drawGlow(c, "#ffe9c4", cx, cy, 27 * u * k, 0.9); drawGlow(c, "#ffffff", cx, cy, 11 * u, 0.9);
        break;
      }
      case "blackhole": {
        const R = 118 * u, H = 15.5 * u, img = disc(p);
        const ring = (front: boolean) => {
          c.save();
          if (front) { c.beginPath(); c.rect(cx - R, cy, R * 2, R); c.clip(); }
          c.globalCompositeOperation = "lighter";
          c.translate(cx, cy); c.scale(1, BLACKHOLE_TILT);
          for (const [speed, a, z] of [[0.09, 0.62, 1], [0.05, 0.3, 1.16]]) { c.save(); c.rotate(T * speed); c.globalAlpha = a; c.drawImage(img, -R * z, -R * z, R * 2 * z, R * 2 * z); c.restore(); }
          c.restore();
        };
        c.globalCompositeOperation = "lighter";
        drawGlow(c, p.clouds[0], cx, cy, 135 * u, 0.42);
        c.globalCompositeOperation = "source-over";
        ring(false);
        // Light bent around the hole.
        c.globalCompositeOperation = "lighter";
        for (const [w, col, a] of [[9, p.clouds[0], 0.35], [4, p.glow, 0.75], [1.3, "#fff8ea", 1]] as const) { c.strokeStyle = rgba(col, a * (0.88 + 0.12 * Math.sin(T * 1.7))); c.lineWidth = w * Math.max(0.5, u * 0.32); c.beginPath(); c.arc(cx, cy, H * 1.13, 0, TAU); c.stroke(); }
        c.globalCompositeOperation = "source-over";
        const g = c.createRadialGradient(cx, cy, H * 0.7, cx, cy, H * 1.12);
        g.addColorStop(0, "#000"); g.addColorStop(0.75, "#000"); g.addColorStop(1, "rgba(0,0,0,0)");
        c.fillStyle = g; c.beginPath(); c.arc(cx, cy, H * 1.12, 0, TAU); c.fill();
        break;
      }
      case "solar": {
        e.rings.forEach((r) => {
          c.strokeStyle = rgba(mix(r.color ?? p.line, "#ffffff", 0.3), 0.26); c.lineWidth = 1;
          c.beginPath(); c.ellipse(cx, cy, r.r * u, r.r * r.squash * u, 0, 0, TAU); c.stroke();
        });
        // Asteroid belt, going round slowly between two orbits.
        const mid = Math.floor(e.rings.length / 2), a = e.rings[mid]?.r ?? 60, b = e.rings[mid + 1]?.r ?? a + 12, belt = (a + b) / 2;
        for (let i = 0; i < 170; i++) {
          const r = belt + (hash("belt", i) - 0.5) * 5.5, q = i * GOLDEN + T * 0.02, k = 0.5 + hash("belt", i + 500) * 1.2;
          c.fillStyle = rgba("#d8c8b4", 0.25 + 0.4 * hash("belt", i + 900));
          c.fillRect(cx + Math.cos(q) * r * u, cy + Math.sin(q) * r * u * 0.7, k, k);
        }
        this.sun(c, cx, cy, 8.5 * u, T);
        e.groups.forEach((q, i) => this.ball(c, q.x, q.y, q.r, q.color, T, i, cx, cy));
        break;
      }
      case "planet": {
        const R = GLOBE_R * u;
        c.globalCompositeOperation = "lighter";
        drawGlow(c, p.clouds[0], cx, cy, R * 1.75, 0.85); drawGlow(c, p.glow, cx, cy, R * 1.45, 0.5);
        c.globalCompositeOperation = "source-over";
        const g = c.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R);
        g.addColorStop(0, mix(p.clouds[1], "#ffffff", 0.14)); g.addColorStop(0.5, mix(p.clouds[1], p.top, 0.52)); g.addColorStop(0.88, mix(p.bottom, "#05030c", 0.45)); g.addColorStop(1, mix(p.clouds[0], p.top, 0.35));
        c.fillStyle = g; c.beginPath(); c.arc(cx, cy, R, 0, TAU); c.fill();
        c.save(); c.beginPath(); c.arc(cx, cy, R, 0, TAU); c.clip();
        c.globalCompositeOperation = "lighter";
        e.groups.forEach((q) => drawGlow(c, q.color, cx + (q.x - cx) * 0.68, cy + (q.y - cy) * 0.68, R * 0.5, 0.3));
        c.strokeStyle = rgba(p.glow, 0.13); c.lineWidth = 1;
        for (let i = 1; i < 6; i++) { const y = R * Math.cos((i / 6) * Math.PI), r = Math.sqrt(R * R - y * y); c.beginPath(); c.ellipse(cx, cy + y * 0.96, r, r * 0.16, 0, 0, TAU); c.stroke(); }
        for (let i = 0; i < 7; i++) { const q = ((i / 7) * Math.PI + T * 0.03) % Math.PI; c.beginPath(); c.ellipse(cx, cy, Math.abs(Math.cos(q)) * R, R, 0, 0, TAU); c.stroke(); }
        // Clouds drifting round it.
        const cl = clouds({ ...p, clouds: ["#ffffff", "#ffe6f6", "#e6dcff"] }, false, 0.8, 4), W = R * 5.4, off = (T * R * 0.02) % W;
        c.globalAlpha = 0.26;
        for (const d of [-W, 0]) c.drawImage(cl, cx - R * 1.4 + off + d, cy - R * 1.3, W, R * 2.6);
        c.restore();
        c.globalCompositeOperation = "lighter";
        c.strokeStyle = rgba(p.glow, 0.75); c.lineWidth = Math.max(1, u * 0.45); c.beginPath(); c.arc(cx, cy, R, 0, TAU); c.stroke();
        c.strokeStyle = rgba(p.glow, 0.2); c.lineWidth = Math.max(3, u * 1.8); c.beginPath(); c.arc(cx, cy, R + u * 0.8, 0, TAU); c.stroke();
        break;
      }
      case "clean":
        c.globalCompositeOperation = "lighter";
        for (let i = 0; i < 3; i++) drawGlow(c, p.clouds[i], e.w * (0.5 + 0.34 * Math.sin(T * 0.05 + i * 2.1)), e.h * (0.5 + 0.3 * Math.cos(T * 0.04 + i * 1.7)), Math.max(e.w, e.h) * 0.42, 0.3);
        for (let i = 0; i < 36; i++) { const q = (hash("m", i) + T * 0.006 * (0.5 + hash("m", i + 50))) % 1; drawGlow(c, p.glow, e.w * ((hash("m", i + 100) + Math.sin(T * 0.1 + i) * 0.02 + 1) % 1), e.h * (1 - q), 4 + 5 * hash("m", i + 150), Math.sin(q * Math.PI) * 0.5); }
    }
  }

  private sun(c: Ctx, x: number, y: number, r: number, T: number) {
    c.save();
    c.globalCompositeOperation = "lighter";
    const k = 1 + 0.05 * Math.sin(T * 1.1);
    drawGlow(c, "#ff8a2b", x, y, r * 5.4 * k, 0.55); drawGlow(c, "#ffc65c", x, y, r * 3 * k, 0.75);
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * TAU + T * 0.05, len = r * (1.7 + 0.45 * Math.sin(T * 0.9 + i * 2.3));
      const g = c.createLinearGradient(x, y, x + Math.cos(a) * len, y + Math.sin(a) * len);
      g.addColorStop(0.4, "rgba(255,190,90,.34)"); g.addColorStop(1, "rgba(255,140,40,0)");
      c.strokeStyle = g; c.lineWidth = r * 0.3; c.beginPath(); c.moveTo(x, y); c.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len); c.stroke();
    }
    c.globalCompositeOperation = "source-over";
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, "#fffbe8"); g.addColorStop(0.5, "#ffd977"); g.addColorStop(0.85, "#ff9f35"); g.addColorStop(1, "#f26a16");
    c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill();
    c.restore();
  }

  /** A planet lit from the sun's side. */
  private ball(c: Ctx, x: number, y: number, r: number, color: string, T: number, i: number, sx: number, sy: number) {
    const l = Math.hypot(sx - x, sy - y) || 1, dx = (sx - x) / l, dy = (sy - y) / l;
    c.save();
    c.globalCompositeOperation = "lighter"; drawGlow(c, color, x, y, r * 2.6, 0.55); c.globalCompositeOperation = "source-over";
    const rings = i % 4 === 2;
    const halo = (from: number, to: number) => { for (const [k, a] of [[1.55, 0.55], [1.75, 0.35], [1.95, 0.5]]) { c.strokeStyle = rgba(mix(color, "#ffffff", 0.45), a); c.lineWidth = Math.max(1, r * 0.13); c.beginPath(); c.ellipse(x, y, r * k, r * k * 0.32, -0.35, from, to); c.stroke(); } };
    if (rings) halo(Math.PI, TAU);
    c.save();
    c.beginPath(); c.arc(x, y, r, 0, TAU); c.clip();
    c.fillStyle = mix(color, "#0a0820", 0.25); c.fillRect(x - r, y - r, r * 2, r * 2);
    // Bands or patches, turning slowly.
    for (let k = 0; k < 7; k++) {
      c.fillStyle = rgba(mix(color, k % 2 ? "#ffffff" : "#120a2a", 0.4), 0.42);
      const yy = y - r + ((k + 0.5) / 7) * 2 * r + Math.sin(T * 0.15 + k + i) * r * 0.05;
      c.beginPath(); c.ellipse(x + Math.sin(T * 0.12 + k * 1.9) * r * 0.35, yy, r * 1.25, r * (0.05 + 0.09 * hash("b", k + i * 9)), 0.12, 0, TAU); c.fill();
    }
    const g = c.createRadialGradient(x + dx * r * 0.6, y + dy * r * 0.6, r * 0.1, x, y, r * 1.35);
    g.addColorStop(0, "rgba(255,255,255,.5)"); g.addColorStop(0.35, "rgba(255,255,255,0)"); g.addColorStop(0.6, "rgba(4,2,16,.25)"); g.addColorStop(1, "rgba(4,2,16,.85)");
    c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2);
    c.restore();
    if (rings) halo(0, Math.PI);
    c.restore();
  }

  private focus(c: Ctx, e: Env, T: number) {
    c.globalCompositeOperation = "lighter";
    drawGlow(c, e.palette.clouds[1], e.cx, e.cy, 42 * e.unit * (1 + 0.05 * Math.sin(T)), 0.7); drawGlow(c, e.palette.glow, e.cx, e.cy, 17 * e.unit, 0.7);
    e.rings.forEach((r, i) => {
      const R = r.r * e.unit;
      for (const [w, a] of [[9, 0.07], [3.5, 0.16], [1.2, 0.6]]) { c.strokeStyle = rgba(e.palette.glow, a / (1 + i * 0.3)); c.lineWidth = w; c.beginPath(); c.arc(e.cx, e.cy, R, 0, TAU); c.stroke(); }
      // A brighter piece going round.
      const a0 = T * (0.16 - i * 0.035) * (i % 2 ? -1 : 1) + i * 2;
      for (let k = 0; k < 14; k++) { c.strokeStyle = rgba("#ffffff", 0.5 * (1 - k / 14)); c.lineWidth = 2; c.beginPath(); c.arc(e.cx, e.cy, R, a0 - k * 0.045 - 0.05, a0 - k * 0.045); c.stroke(); }
    });
  }

  private cluster(c: Ctx, e: Env, s: FlatScene, T: number) {
    e.groups.forEach((g, i) => {
      // A soft shape that slowly wobbles.
      const N = 44, pts = Array.from({ length: N }, (_, k) => {
        const a = (k / N) * TAU, r = g.r * (1.05 + 0.05 * Math.sin(a * 3 + T * 0.5 + i) + 0.035 * Math.sin(a * 5 - T * 0.4 + i * 2));
        return [g.x + Math.cos(a) * r, g.y + Math.sin(a) * r] as const;
      });
      c.save();
      c.globalCompositeOperation = "lighter"; drawGlow(c, g.color, g.x, g.y, g.r * 1.8, 0.42); c.globalCompositeOperation = "source-over";
      c.beginPath(); pts.forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y))); c.closePath();
      const f = c.createRadialGradient(g.x, g.y, 0, g.x, g.y, g.r * 1.1);
      f.addColorStop(0, rgba(g.color, 0.08)); f.addColorStop(1, rgba(g.color, 0.28));
      c.fillStyle = f; c.fill();
      c.strokeStyle = rgba(g.color, 0.75); c.lineWidth = 1.5; c.stroke();
      c.restore();
    });
    void s;
  }

  private timeline(c: Ctx, e: Env, s: FlatScene) {
    const step = s.layout.lanes.length > 1 ? Math.abs(s.layout.lanes[0].y - s.layout.lanes[1].y) : 13;
    for (const [i, l] of s.layout.lanes.entries()) {
      const y = e.world(0, l.y).y, hgt = step * e.unit * 0.86;
      const g = c.createLinearGradient(0, 0, e.w, 0);
      g.addColorStop(0, rgba(l.color, 0.22)); g.addColorStop(0.5, rgba(l.color, i % 2 ? 0.07 : 0.11)); g.addColorStop(1, rgba(l.color, 0.03));
      c.fillStyle = g;
      c.beginPath(); c.roundRect(6, y - hgt / 2, e.w - 12, hgt, Math.min(10, hgt / 2)); c.fill();
      c.strokeStyle = rgba(l.color, 0.22); c.lineWidth = 1; c.beginPath(); c.moveTo(10, y); c.lineTo(e.w - 10, y); c.stroke();
    }
  }
}
