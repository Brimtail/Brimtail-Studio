// What belongs to each style in 3D: the raccoon, spiral dust, the black hole, the sun and its planets,
// the globe. Each is built when its style opens and thrown away when it closes.
import * as THREE from "three";
import type { GraphLook, Palette, Quality, View } from "./look";
import { hexRgb, mix, rgba } from "./look";
import { GLOBE_R, GOLDEN, type Layout, hash } from "./layouts";
import { LOGO_WEB, LOGO_WEB_LINES } from "./logoPoints";
import { disc } from "./backdrop";
import type { Face } from "./sky";
import { canvas, clouds, glow, lively, raccoon } from "./sky";

export interface Art {
  group: THREE.Group;
  /** Moves it along: t in seconds, and what the raccoon's face does. */
  tick(t: number, face: Face, look: GraphLook): void;
  dispose(): void;
}
const col = (hex: string) => new THREE.Color().setRGB(...(hexRgb(hex).map((v) => v / 255) as [number, number, number]));
const tex = (c: HTMLCanvasElement) => {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
};
export const NOISE_GLSL = /* glsl */ `
  float h3(vec3 p){ p = fract(p * .3183099 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float n3(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.-2.*f);
    return mix(mix(mix(h3(i), h3(i+vec3(1,0,0)), f.x), mix(h3(i+vec3(0,1,0)), h3(i+vec3(1,1,0)), f.x), f.y),
               mix(mix(h3(i+vec3(0,0,1)), h3(i+vec3(1,0,1)), f.x), mix(h3(i+vec3(0,1,1)), h3(i+vec3(1,1,1)), f.x), f.y), f.z); }
  float fbm(vec3 p){ float s = 0., a = .5; for (int i = 0; i < 4; i++) { s += a * n3(p); p = p * 2.03 + 7.1; a *= .5; } return s; }`;
const VERT = /* glsl */ `varying vec3 vP; varying vec3 vN; varying vec3 vV;
  void main(){ vP = position; vN = normalize(normalMatrix * normal); vec4 m = modelViewMatrix * vec4(position, 1.); vV = normalize(-m.xyz); gl_Position = projectionMatrix * m; }`;

function sprite(color: string, size: number, opacity: number): THREE.Sprite {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex(glow(color)), transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
  s.scale.setScalar(size * 2);
  return s;
}
/** A see-through ball that's brightest at its edge. */
function shell(r: number, color: string, power: number, strength: number, side: THREE.Side = THREE.FrontSide): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(r, 40, 28),
    new THREE.ShaderMaterial({
      uniforms: { c: { value: col(color) }, p: { value: power }, s: { value: strength } }, vertexShader: VERT, transparent: true, depthWrite: false, side, blending: THREE.AdditiveBlending,
      fragmentShader: "uniform vec3 c; uniform float p, s; varying vec3 vN; varying vec3 vV; void main(){ float f = pow(1. - abs(dot(normalize(vN), normalize(vV))), p); gl_FragColor = vec4(c, f * s + .025 * s); }",
    }),
  );
}
/** Air round the globe: brightest at the ground, gone at the top. */
function air(r: number, color: string): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(r, 64, 40),
    new THREE.ShaderMaterial({
      uniforms: { c: { value: col(color) } }, vertexShader: VERT, transparent: true, depthWrite: false, side: THREE.BackSide, blending: THREE.AdditiveBlending,
      fragmentShader: "uniform vec3 c; varying vec3 vN; varying vec3 vV; void main(){ float f = min(1., abs(dot(normalize(vN), normalize(vV))) / .5); gl_FragColor = vec4(c, f * f * .8); }",
    }),
  );
}
function circle(r: number, color: string, opacity: number): THREE.LineLoop {
  const pts = Array.from({ length: 128 }, (_, i) => new THREE.Vector3(Math.cos((i / 128) * Math.PI * 2) * r, 0, Math.sin((i / 128) * Math.PI * 2) * r));
  return new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity, depthWrite: false }));
}
/** Small soft points of light. */
export function dust(points: { x: number; y: number; z: number; color: string; size: number }[], opacity = 1): THREE.Points {
  const g = new THREE.BufferGeometry(), p = new Float32Array(points.length * 3), c = new Float32Array(points.length * 3), s = new Float32Array(points.length);
  points.forEach((q, i) => { p.set([q.x, q.y, q.z], i * 3); c.set(hexRgb(q.color).map((v) => v / 255), i * 3); s[i] = q.size; });
  g.setAttribute("position", new THREE.BufferAttribute(p, 3)); g.setAttribute("aColor", new THREE.BufferAttribute(c, 3)); g.setAttribute("aSize", new THREE.BufferAttribute(s, 1));
  return new THREE.Points(g, new THREE.ShaderMaterial({
    uniforms: { uT: { value: 0 }, uPx: { value: 1 }, uO: { value: opacity } }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: "attribute vec3 aColor; attribute float aSize; uniform float uT, uPx; varying vec3 vC; varying float vA; void main(){ vC = aColor; vec4 m = modelViewMatrix * vec4(position, 1.); vA = .65 + .35 * sin(uT * 1.4 + position.x * 3. + position.z * 5.); gl_PointSize = clamp(aSize * uPx / -m.z, 1., 60.); gl_Position = projectionMatrix * m; }",
    fragmentShader: "uniform float uO; varying vec3 vC; varying float vA; void main(){ float d = length(gl_PointCoord - .5) * 2.; float a = exp(-d * d * 4.) - .018; if (a <= 0.) discard; gl_FragColor = vec4(vC, a * vA * uO); }",
  }));
}

/** Throws away everything a part of the scene holds on the graphics card. */
export function disposeAll(o: THREE.Object3D) {
  o.traverse((x: any) => {
    x.geometry?.dispose?.();
    for (const m of [x.material].flat().filter(Boolean)) {
      for (const v of [...Object.values(m), ...Object.values(m.uniforms ?? {}).map((u: any) => u.value)]) if (v instanceof THREE.Texture) v.dispose();
      m.dispose();
    }
  });
}

const AMOUNT: Record<Quality, number> = { low: 0.4, medium: 1, high: 2 };

export function buildArt(view: View, layout: Layout, p: Palette, quality: Quality): Art {
  const group = new THREE.Group(), much = AMOUNT[quality], ticks: Art["tick"][] = [];
  const add = <T extends THREE.Object3D>(o: T, at?: [number, number, number]): T => { if (at) o.position.set(...at); group.add(o); return o; };
  const art = view.mode === "global" || (view.mode === "focus" && !view.focus);

  if (view.mode === "cluster") {
    layout.groups.forEach((g, i) => {
      const s = add(shell(g.r * 1.06, g.color, 1.7, 0.85), [g.x, g.y, g.z]), l = add(sprite(g.color, g.r * 1.5, 0.3), [g.x, g.y, g.z]);
      ticks.push((t) => (s.scale.setScalar(1 + 0.025 * Math.sin(t * 0.8 + i)), l.scale.setScalar(g.r * 3 * (1 + 0.08 * Math.sin(t * 0.6 + i * 2)))));
    });
  } else if (!art) {
    add(sprite(p.glow, 17, 0.8)); add(sprite(p.clouds[1], 42, 0.5));
    layout.rings.forEach((r, i) => {
      const o = add(new THREE.Group());
      o.add(shell(r.r, p.glow, 3.2, 0.32 / (1 + i * 0.5)));
      for (const [x, z] of [[0, 0], [Math.PI / 2, 0], [0, Math.PI / 2]]) { const c = circle(r.r, p.glow, 0.4 / (1 + i * 0.6)); c.rotation.set(x, 0, z); o.add(c); }
      ticks.push((t) => o.rotation.set(t * 0.03 * (i % 2 ? -1 : 1), t * 0.05, 0));
    });
  } else if (view.style === "logo") {
    const r = raccoon(), t0 = tex(r.canvas);
    const m = new THREE.MeshBasicMaterial({ map: t0, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide });
    add(new THREE.Mesh(new THREE.PlaneGeometry(200, 200), m), [0, (12 / 256) * 100, -4]);
    add(sprite(p.clouds[0], 130, 0.35), [0, 0, -14]);
    const v: number[] = [], at = (i: number) => {
      const x = ((LOGO_WEB[i * 2] - 256) / 256) * 100, y = ((268 - LOGO_WEB[i * 2 + 1]) / 256) * 100;
      return [x, y, 14 * Math.max(0, 1 - (x * x + y * y) / 9000) - 3];
    };
    for (const i of LOGO_WEB_LINES) v.push(...at(i));
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(v, 3));
    const lines = new THREE.LineBasicMaterial({ color: new THREE.Color(p.line), transparent: true, opacity: 0.3, depthWrite: false });
    add(new THREE.LineSegments(g, lines));
    add(dust(LOGO_WEB.reduce<{ x: number; y: number; z: number; color: string; size: number }[]>((o, _, i) => { if (i % 2 === 0) { const [x, y, z] = at(i / 2); o.push({ x, y, z, color: p.glow, size: 1.7 }); } return o; }, []), 0.6));
    r.whenReady(() => (t0.needsUpdate = true));
    ticks.push((_, face, look) => {
      const b = look.logo_brightness / 100;
      if (r.draw(face)) t0.needsUpdate = true;
      m.opacity = Math.min(1, 0.06 + b * 0.8 + 0.3 * lively(face));
      lines.opacity = 0.18 + b * 0.35;
    });
  } else if (view.style === "galaxy") {
    const arms = Math.max(2, layout.groups.length), n = Math.round(7000 * much);
    const pts = Array.from({ length: n }, (_, i) => {
      const t = hash("g3", i), r = 6 + 108 * Math.sqrt(t), arm = i % arms, off = (hash("g3", i + 90000) - 0.5) * (hash("g3", i + 50000) + 0.2) * ((Math.PI * 2) / arms) * 0.95, a = (arm / arms) * Math.PI * 2 + r * 0.028 + off;
      return { x: Math.cos(a) * r, y: (hash("g3", i + 20000) - 0.5) * 15 * Math.pow(1.05 - t, 1.6) + (hash("g3", i + 21000) - 0.5) * 2.5, z: -Math.sin(a) * r, color: i % 5 === 0 ? "#ffffff" : p.clouds[i % 3], size: i % 9 === 0 ? 15 : 1.1 + hash("g3", i + 30000) * 1.6 };
    });
    add(dust(pts.filter((x) => x.size > 5), 0.055)); add(dust(pts.filter((x) => x.size <= 5), 0.85));
    const a = add(sprite("#ffe9c4", 26, 0.9)), b = add(sprite(p.clouds[1], 55, 0.55)); add(sprite("#ffffff", 9, 0.9));
    ticks.push((t) => (a.scale.setScalar(52 * (1 + 0.05 * Math.sin(t))), b.scale.setScalar(110 * (1 + 0.06 * Math.sin(t * 0.7)))));
  } else if (view.style === "blackhole") {
    for (const [size, a, speed, y] of [[118, 0.6, 0.09, 0], [134, 0.28, 0.05, 0.7]] as const) {
      const m = add(new THREE.Mesh(new THREE.PlaneGeometry(size * 2, size * 2), new THREE.MeshBasicMaterial({ map: tex(disc(p)), transparent: true, opacity: a, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide })), [0, y, 0]);
      m.rotation.x = -Math.PI / 2;
      ticks.push((t) => (m.rotation.z = -t * speed));
    }
    add(new THREE.Mesh(new THREE.SphereGeometry(14.6, 40, 28), new THREE.MeshBasicMaterial({ color: 0x000000 })));
    // Light bent round the hole: always faces you.
    const c = canvas(512, 512), x = c.getContext("2d")!, g = x.createRadialGradient(256, 256, 0, 256, 256, 256);
    g.addColorStop(0.5, rgba(p.glow, 0)); g.addColorStop(0.555, rgba("#fffaf0", 1)); g.addColorStop(0.6, rgba(p.glow, 0.75)); g.addColorStop(0.72, rgba(p.clouds[0], 0.28)); g.addColorStop(1, rgba(p.clouds[0], 0));
    x.fillStyle = g; x.fillRect(0, 0, 512, 512);
    const ring = add(new THREE.Sprite(new THREE.SpriteMaterial({ map: tex(c), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })));
    add(sprite(p.clouds[0], 120, 0.3));
    ticks.push((t) => ring.scale.setScalar(57 * (1 + 0.012 * Math.sin(t * 1.7))));
  } else if (view.style === "solar") {
    const u = { t: { value: 0 } };
    add(new THREE.Mesh(new THREE.SphereGeometry(9, 48, 32), new THREE.ShaderMaterial({
      uniforms: u, vertexShader: VERT,
      fragmentShader: `uniform float t; varying vec3 vP; varying vec3 vN; varying vec3 vV; ${NOISE_GLSL} void main(){ float n = fbm(vP * .42 + vec3(0., t * .12, t * .05)); n = fbm(vP * .8 + n * 2.4); float f = dot(normalize(vN), normalize(vV)); vec3 c = mix(vec3(.93,.36,.06), vec3(1.,.93,.62), smoothstep(.25, .72, n)); gl_FragColor = vec4(mix(vec3(1.,.55,.16), c, smoothstep(0., .55, f)) + .12, 1.); }`,
    })));
    const h1 = add(sprite("#ffc65c", 27, 0.8)); add(sprite("#ff8a2b", 52, 0.5));
    ticks.push((t) => ((u.t.value = t), h1.scale.setScalar(54 * (1 + 0.05 * Math.sin(t * 1.1)))));
    layout.rings.forEach((r) => add(circle(r.r, mix(r.color ?? p.line, "#ffffff", 0.3), 0.32)));
    const mid = Math.floor(layout.rings.length / 2), a = layout.rings[mid]?.r ?? 60, belt = (a + (layout.rings[mid + 1]?.r ?? a + 12)) / 2;
    const rocks = add(dust(Array.from({ length: Math.round(700 * much) }, (_, i) => { const r = belt + (hash("b3", i) - 0.5) * 6, q = i * GOLDEN; return { x: Math.cos(q) * r, y: (hash("b3", i + 9000) - 0.5) * 2.2, z: Math.sin(q) * r, color: "#d8c8b4", size: 0.5 + hash("b3", i + 5000) }; }), 0.75));
    ticks.push((t) => (rocks.rotation.y = t * 0.02));
    layout.groups.forEach((g, i) => {
      const c = canvas(256, 128), x = c.getContext("2d")!;
      x.fillStyle = mix(g.color, "#0a0820", 0.15); x.fillRect(0, 0, 256, 128);
      for (let k = 0; k < 26; k++) { x.fillStyle = rgba(mix(g.color, k % 2 ? "#ffffff" : "#120a2a", 0.45), 0.35); x.beginPath(); x.ellipse(hash("p", k + i * 40) * 256, (k / 26) * 128, 60 + 120 * hash("p", k + 500), 1.5 + 5 * hash("p", k + 700 + i), 0, 0, 7); x.fill(); }
      const u2 = { map: { value: tex(c) }, c: { value: col(g.color) }, sun: { value: new THREE.Vector3(-g.x, -g.y, -g.z).normalize() }, t: { value: 0 } };
      const ball = add(new THREE.Mesh(new THREE.SphereGeometry(g.r, 36, 24), new THREE.ShaderMaterial({
        uniforms: u2, vertexShader: "varying vec2 vU; varying vec3 vN, vW, vV; void main(){ vU = uv; vN = normalize(normalMatrix * normal); vW = normalize(mat3(modelMatrix) * normal); vec4 m = modelViewMatrix * vec4(position,1.); vV = normalize(-m.xyz); gl_Position = projectionMatrix * m; }",
        fragmentShader: "uniform sampler2D map; uniform vec3 c, sun; uniform float t; varying vec2 vU; varying vec3 vN, vW, vV; void main(){ vec3 k = pow(texture2D(map, vec2(fract(vU.x + t * .012), vU.y)).rgb, vec3(.45)); float l = .2 + 1. * smoothstep(-.25, .8, dot(vW, sun)); float f = pow(1. - max(0., dot(vN, vV)), 2.5); gl_FragColor = vec4(k * l + c * f * .8, 1.); }",
      })), [g.x, g.y, g.z]);
      add(sprite(g.color, g.r * 2.4, 0.4), [g.x, g.y, g.z]);
      if (i % 4 === 2) { const r = add(new THREE.Mesh(new THREE.RingGeometry(g.r * 1.45, g.r * 2.1, 64), new THREE.MeshBasicMaterial({ color: new THREE.Color(mix(g.color, "#ffffff", 0.4)), transparent: true, opacity: 0.42, side: THREE.DoubleSide, depthWrite: false })), [g.x, g.y, g.z]); r.rotation.set(-1.25, 0.25, 0); }
      ball.rotation.z = 0.2;
      ticks.push((t) => (u2.t.value = t + i * 20));
    });
  } else if (view.style === "planet") {
    const u = { t: { value: 0 }, a: { value: col(mix(p.clouds[1], p.top, 0.45)) }, b: { value: col(mix(p.top, "#05030c", 0.2)) }, g: { value: col(p.glow) } };
    add(new THREE.Mesh(new THREE.SphereGeometry(GLOBE_R, 72, 48), new THREE.ShaderMaterial({
      uniforms: u, vertexShader: VERT,
      fragmentShader: `uniform float t; uniform vec3 a, b, g; varying vec3 vP; varying vec3 vN; varying vec3 vV; ${NOISE_GLSL} void main(){ vec3 q = normalize(vP); float land = smoothstep(.47, .56, fbm(q * 2.6 + 3.)); vec3 c = mix(b, a, land * .9 + .1); c += g * .1 * smoothstep(.49, .5, fbm(q * 2.6 + 3.)) * (1. - smoothstep(.5, .53, fbm(q * 2.6 + 3.)));
        float cl = smoothstep(.5, .75, fbm(q * 3.4 + vec3(t * .03, 0., t * .02))); c = mix(c, vec3(1., .92, .98), cl * .28); float f = pow(1. - max(0., dot(normalize(vN), normalize(vV))), 2.6); gl_FragColor = vec4(c + g * f * .85, 1.); }`,
    })));
    for (let i = 1; i < 6; i++) { const y = GLOBE_R * Math.cos((i / 6) * Math.PI), c = circle(Math.sqrt(GLOBE_R * GLOBE_R - y * y) + 0.3, p.glow, 0.14); add(c, [0, y, 0]); }
    for (let i = 0; i < 6; i++) { const c = circle(GLOBE_R + 0.3, p.glow, 0.12); c.rotation.set(Math.PI / 2, 0, (i / 6) * Math.PI); add(c); }
    add(air(GLOBE_R * 1.13, p.glow)); add(sprite(p.clouds[0], GLOBE_R * 1.9, 0.5));
    ticks.push((t) => (u.t.value = t));
  } else {
    const d = add(dust(Array.from({ length: Math.round(420 * much) }, (_, i) => ({ x: (hash("c3", i) - 0.5) * 330, y: (hash("c3", i + 1000) - 0.5) * 240, z: (hash("c3", i + 2000) - 0.5) * 330, color: i % 3 ? p.glow : "#ffffff", size: 1 + hash("c3", i + 3000) * 2.6 })), 0.65));
    ticks.push((t) => d.rotation.set(Math.sin(t * 0.05) * 0.1, t * 0.012, 0));
  }

  return {
    group,
    tick: (t, face, look) => {
      ticks.forEach((f) => f(t, face, look));
      group.traverse((o: any) => { if (o.isPoints) o.material.uniforms.uT.value = t; });
    },
    dispose: () => disposeAll(group),
  };
}

/** The sky all around: clouds on a big ball, and stars. */
export function buildSky(p: Palette, quality: Quality): THREE.Group {
  const g = new THREE.Group(), m = new THREE.Mesh(new THREE.SphereGeometry(1400, 48, 32), new THREE.MeshBasicMaterial({ map: tex(clouds(p, true)), side: THREE.BackSide, depthWrite: false }));
  m.renderOrder = -10;
  g.add(m);
  const n = Math.round(1700 * AMOUNT[quality]);
  const s = dust(Array.from({ length: n }, (_, i) => {
    const y = hash("s3", i) * 2 - 1, a = hash("s3", i + 40000) * Math.PI * 2, r = Math.sqrt(1 - y * y), R = 700 + 500 * hash("s3", i + 80000);
    return { x: Math.cos(a) * r * R, y: y * R, z: Math.sin(a) * r * R, color: ["#ffffff", "#cfd8ff", "#ffe9c9", "#e4c9ff"][i % 4], size: 4 + Math.pow(hash("s3", i + 120000), 5) * 17 };
  }));
  s.renderOrder = -9;
  g.add(s);
  return g;
}
