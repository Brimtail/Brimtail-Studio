// The 3D graph: drag to turn it, scroll to fly in and out, click a dot to fly to it. It turns slowly
// by itself until you touch it. The animations and names are the flat graph's, drawn on top.
import { useEffect, useImperativeHandle, useMemo, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { GraphNode } from "@brimtail/shared-types";
import type { Env, Spot } from "./effects";
import { GLOBE_R, type Layout, arrange, hash } from "./layouts";
import { hexRgb, paletteOf, sizeOf } from "./look";
import { type Art, buildArt, buildSky, disposeAll } from "./spaceArt";
import { FPS, type GraphViewProps, NAMED, linkShown, onPath, pathKeys, seconds, tag, testDots, useDirector } from "./stage";

const FOV = 50;
const MOVE = 0.95; // seconds for dots gliding to a new arrangement, and for flying
const RATIO = { low: 0.8, medium: 1.25, high: 2 } as const;
const glide = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const DISC = new Set(["galaxy", "blackhole", "solar"]);

interface Dot { n: GraphNode; i: number; shown: boolean; r: number; dim: boolean; color: string }
interface Flight { t0: number; from: THREE.Vector3; to: THREE.Vector3; aim0: THREE.Vector3; aim1: THREE.Vector3 }

const DOT_VERT = /* glsl */ `attribute vec3 aColor; attribute float aSize, aPhase, aDim; uniform float uPx, uT, uGrow; varying vec3 vC; varying float vD, vB;
  void main(){ vC = aColor; vD = aDim; vB = .5 + .5 * sin(uT * 1.3 + aPhase); vec4 m = modelViewMatrix * vec4(position, 1.); gl_PointSize = aSize <= 0. ? 0. : clamp(aSize * uGrow * uPx / -m.z, 2.5, 260.); gl_Position = projectionMatrix * m; }`;

export default function SpaceGraph(props: GraphViewProps) {
  const { data, view, g, handle } = props;
  const box = useRef<HTMLDivElement>(null);
  const front = useRef<HTMLCanvasElement>(null);
  const director = useDirector(props);
  const layout = useMemo<Layout>(() => arrange(view, data, true, g.link_strength)!, [data, view.mode, view.style, view.clusterBy, view.focus, view.depth, view.mode === "focus" ? view.visible : null, view.style === "clean" ? g.link_strength : 0]);
  const now = useRef({ ...props, layout, path: pathKeys(view.path) });
  now.current = { ...props, layout, path: pathKeys(view.path) };
  const world = useRef<ReturnType<typeof build> | null>(null);

  function build(el: HTMLDivElement) {
    const renderer = new THREE.WebGLRenderer({ antialias: now.current.g.quality !== "low", powerPreference: "high-performance" });
    renderer.domElement.style.cssText = "position:absolute;inset:0;width:100%;height:100%;touch-action:none;outline:none";
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(FOV, 1, 0.5, 4000);
    const controls = new OrbitControls(camera, renderer.domElement);
    Object.assign(controls, { enableDamping: true, dampingFactor: 0.07, rotateSpeed: 0.65, zoomSpeed: 0.9, minDistance: 12, maxDistance: 620, autoRotateSpeed: 0.45, zoomToCursor: true });

    // ---- Dots: sharp middles first, then their glow ----
    const geo = new THREE.BufferGeometry(), uni = { uPx: { value: 1 }, uT: { value: 0 }, uGrow: { value: 0 } };
    const cores = new THREE.Points(geo, new THREE.ShaderMaterial({ uniforms: uni, vertexShader: DOT_VERT, fragmentShader: "varying vec3 vC; varying float vD, vB; void main(){ vec2 q = (gl_PointCoord - .5) * 2.; float d = length(q); if (d > .36) discard; float l = 1. - smoothstep(0., .5, length(q - vec2(-.1, -.12))); gl_FragColor = vec4(mix(vC * .86 + l * .2, vec3(.23,.2,.35), vD), 1.); }" }));
    const halos = new THREE.Points(geo, new THREE.ShaderMaterial({ uniforms: uni, vertexShader: DOT_VERT, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fragmentShader: "varying vec3 vC; varying float vD, vB; void main(){ float d = length(gl_PointCoord - .5) * 2.; float a = pow(max(0., 1. - d), 2.2) * (.42 + .2 * vB) * (1. - vD); if (a < .01) discard; gl_FragColor = vec4(vC, a); }" }));
    cores.renderOrder = 4; halos.renderOrder = 5;
    const lineGeo = new THREE.BufferGeometry(), lines = new THREE.LineSegments(lineGeo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.3, blending: THREE.AdditiveBlending, depthWrite: false }));
    lines.renderOrder = 2;
    for (const o of [cores, halos, lines]) (o.frustumCulled = false), scene.add(o);

    let dots = new Map<string, Dot>(), list: Dot[] = [], pos = new Float32Array(0), from = new Float32Array(0), to = new Float32Array(0);
    let near = new Map<string, string[]>(), edges: { a: number; b: number }[] = [];
    let moveAt = -9, moving = false, flight: Flight | null = null, sky: THREE.Group | null = null, art: Art | null = null, artKey = "", skyKey = "";
    let hover: string | null = null, mouse: { x: number; y: number } | null = null, touched = false, dirty = true, born = seconds();
    const v = new THREE.Vector3();

    const setData = () => {
      const { data, layout } = now.current, old = dots, oldPos = pos;
      dots = new Map();
      pos = new Float32Array(data.nodes.length * 3); from = new Float32Array(pos.length); to = new Float32Array(pos.length);
      const phase = new Float32Array(data.nodes.length);
      list = data.nodes.map((n, i) => {
        const had = old.get(n.id), p = layout.pos.get(n.id) ?? { x: 0, y: 0, z: 0 };
        const d: Dot = { n, i, shown: true, r: 1, dim: false, color: n.color };
        dots.set(n.id, d);
        pos.set(had ? [oldPos[had.i * 3], oldPos[had.i * 3 + 1], oldPos[had.i * 3 + 2]] : [p.x, p.y, p.z], i * 3);
        phase[i] = hash(n.id) * 6.28;
        return d;
      });
      near = new Map();
      for (const e of data.edges) if (dots.has(e.source) && dots.has(e.target)) for (const [a, b] of [[e.source, e.target], [e.target, e.source]]) near.has(a) ? near.get(a)!.push(b) : near.set(a, [b]);
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      geo.setAttribute("aPhase", new THREE.BufferAttribute(phase, 1));
      for (const [k, s] of [["aColor", 3], ["aSize", 1], ["aDim", 1]] as const) geo.setAttribute(k, new THREE.BufferAttribute(new Float32Array(data.nodes.length * s), s));
      if (hover && !dots.has(hover)) hover = null;
    };
    /** Dots glide from where they are to the new arrangement. */
    const move = () => {
      from.set(pos);
      for (const d of list) { const p = now.current.layout.pos.get(d.n.id); to.set(p ? [p.x, p.y, p.z] : [pos[d.i * 3], pos[d.i * 3 + 1], pos[d.i * 3 + 2]], d.i * 3); }
      // The clock starts on the next frame drawn: a slow first frame must not eat the whole glide.
      moveAt = 0;
      moving = dirty = true;
    };
    /** Colours, sizes and links for the current filters, search, hover and path. */
    const paintDots = () => {
      const { view: w, layout, g } = now.current, ring = hover ? new Set([hover, ...(near.get(hover) ?? [])]) : null, path = w.path ? new Set(w.path) : null;
      const c = geo.attributes.aColor?.array as Float32Array | undefined, s = geo.attributes.aSize?.array as Float32Array, m = geo.attributes.aDim?.array as Float32Array;
      if (!c) return;
      for (const d of list) {
        const id = d.n.id;
        d.shown = w.visible.has(id) && layout.pos.has(id);
        d.color = layout.colors?.get(id) ?? d.n.color;
        d.dim = ring ? !ring.has(id) : path ? !path.has(id) : !!w.match && !w.match.has(id);
        d.r = sizeOf(d.n, g.node_size) * 0.17 * (w.style === "logo" && w.mode === "global" ? 0.72 : 1) * (id === hover || id === w.selected || (w.mode === "focus" && id === w.focus) ? 1.5 : 1);
        c.set(hexRgb(d.color).map((x) => x / 255), d.i * 3);
        s[d.i] = d.shown ? (d.r * 2) / 0.36 : 0;
        m[d.i] = d.dim ? 1 : 0;
      }
      for (const k of ["aColor", "aSize", "aDim"]) geo.attributes[k].needsUpdate = true;
      // Many links on screen: each one gets fainter, so they never turn into a white tangle.
      const faint = w.mode === "focus" && w.focus ? 0.8 : w.style === "clean" ? 0.75 : w.style === "logo" ? 0.2 : 0.3;
      const segs: { a: number; b: number }[] = [], cols: number[] = [];
      for (const e of now.current.data.edges) {
        const a = dots.get(e.source), b = dots.get(e.target);
        if (!a?.shown || !b?.shown) continue;
        const mine = hover === e.source || hover === e.target, way = onPath(now.current.path, e);
        if (!mine && !way && (hover || path || !linkShown(e, (id) => dots.get(id)!.n.type, w))) continue;
        segs.push({ a: a.i, b: b.i });
        const k = way ? [3, 2.6, 0.4] : mine ? [2.6, 2.3, 3] : null;
        for (const x of [a, b]) cols.push(...(k ?? hexRgb(x.color).map((q) => Math.pow(q / 255, 2.2) * faint)));
      }
      edges = segs;
      lineGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(segs.length * 6), 3));
      lineGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(cols), 3));
      paintLines();
      dirty = true;
    };
    const paintLines = () => {
      const a = lineGeo.attributes.position;
      if (!a) return;
      edges.forEach((e, k) => { for (let q = 0; q < 3; q++) (a.array[k * 6 + q] = pos[e.a * 3 + q]), (a.array[k * 6 + 3 + q] = pos[e.b * 3 + q]); });
      a.needsUpdate = true;
    };
    const setLook = () => {
      const { view: w, g, layout } = now.current, p = paletteOf(w.style, g.tint);
      renderer.setPixelRatio(Math.min(RATIO[g.quality], (window.devicePixelRatio || 1) * (g.quality === "low" ? 0.8 : 1)));
      const sk = JSON.stringify([p, g.quality]);
      if (sk !== skyKey) {
        skyKey = sk;
        if (sky) (scene.remove(sky), disposeAll(sky));
        scene.add((sky = buildSky(p, g.quality)));
      }
      const ak = JSON.stringify([sk, w.mode, w.style, w.focus, layout.groups, layout.rings]);
      if (ak !== artKey) {
        artKey = ak;
        if (art) (scene.remove(art.group), art.dispose());
        art = buildArt(w, layout, p, g.quality);
        scene.add(art.group);
      }
      resize();
      dirty = true;
    };
    const isLogo = () => now.current.view.style === "logo" && (now.current.view.mode === "global" || (now.current.view.mode === "focus" && !now.current.view.focus));
    const isStyle = (s: string) => now.current.view.style === s && (now.current.view.mode === "global" || (now.current.view.mode === "focus" && !now.current.view.focus));
    /** Discs are seen from above: looking a little under the middle puts them in the middle of the screen. */
    const aim0 = () => new THREE.Vector3(0, [...DISC].some(isStyle) ? -20 : 0, 0);
    /** Where the camera starts for this arrangement. */
    const home = () => {
      const { layout } = now.current, tan = Math.tan((FOV / 2) * (Math.PI / 180)), up = isLogo() ? 0.04 : [...DISC].some(isStyle) ? 0.62 : 0.28, s = Math.sin(up), c = Math.cos(up);
      // As close as it can be with everything still on screen, whichever way it's turned.
      let d = isStyle("planet") ? (GLOBE_R * 1.13) / Math.sin((FOV / 2) * (Math.PI / 180)) : isLogo() ? 112 / tan : 60;
      const aim = aim0();
      const fit = (x: number, y0: number, z: number, r: number) => {
        const y = y0 - aim.y;
        const flat = Math.hypot(x, z), wide = tan * 0.94 * Math.max(0.4, camera.aspect);
        for (let a = 0; a <= 1.6; a += 0.2) {
          const side = isLogo() ? Math.abs(x) : Math.sin(a) * flat, deep = isLogo() ? z : Math.cos(a) * flat, near = deep * c + y * s;
          d = Math.max(d, near + (Math.abs(y * c - deep * s) + r) / (tan * 0.92), near + (side + r) / wide);
        }
      };
      for (const p of layout.pos.values()) fit(p.x, p.y, p.z, 2);
      for (const g of layout.groups) if (now.current.view.mode === "cluster") fit(g.x, g.y, g.z, g.r);
      return new THREE.Vector3(0, s * d + aim.y, c * d);
    };
    const limits = () => {
      const l = isLogo();
      // The raccoon is a drawing: it can be tilted, not seen from behind.
      controls.minAzimuthAngle = l ? -0.62 : -Infinity; controls.maxAzimuthAngle = l ? 0.62 : Infinity;
      controls.minPolarAngle = l ? Math.PI / 2 - 0.45 : 0.05; controls.maxPolarAngle = l ? Math.PI / 2 + 0.4 : Math.PI - 0.05;
    };
    const fly = (pos1: THREE.Vector3, aim: THREE.Vector3) => {
      if (now.current.g.motion === "off") (camera.position.copy(pos1), controls.target.copy(aim), (flight = null));
      else flight = { t0: 0, from: camera.position.clone(), to: pos1, aim0: controls.target.clone(), aim1: aim };
      dirty = true;
    };
    const recenter = (jump = false) => {
      limits();
      touched = false;
      if (jump) (camera.position.copy(home()), controls.target.copy(aim0()), controls.update());
      else fly(home(), aim0());
    };
    const flyTo = (id: string) => {
      const d = dots.get(id);
      if (!d) return;
      touched = true;
      const aim = new THREE.Vector3().fromArray(moving ? to : pos, d.i * 3), dir = isStyle("planet") && d.n.type !== "project" ? aim.clone().normalize() : camera.position.clone().sub(controls.target).normalize();
      if (isLogo()) dir.lerp(new THREE.Vector3(0, 0, 1), 0.6).normalize();
      fly(aim.clone().addScaledVector(dir, 46 + d.r * 4), aim);
    };

    // ---- What's where on screen ----
    let W = 1, H = 1;
    const resize = () => {
      W = Math.max(1, el.clientWidth); H = Math.max(1, el.clientHeight);
      renderer.setSize(W, H, false);
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      uni.uPx.value = (H * renderer.getPixelRatio()) / (2 * Math.tan((FOV / 2) * (Math.PI / 180)));
      dirty = true;
    };
    const pxAt = (depth: number) => H / (2 * Math.tan((FOV / 2) * (Math.PI / 180))) / Math.max(0.5, depth);
    const project = (x: number, y: number, z: number) => {
      v.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      const depth = -v.z;
      if (depth < 1) return null;
      v.applyMatrix4(camera.projectionMatrix);
      return { x: ((v.x + 1) / 2) * W, y: ((1 - v.y) / 2) * H, depth };
    };
    /** Behind the globe (or in the shadow of it)? */
    const covered = (i: number) => {
      if (!isStyle("planet")) return false;
      const p = v.fromArray(pos, i * 3), c = camera.position, dx = p.x - c.x, dy = p.y - c.y, dz = p.z - c.z, l = Math.hypot(dx, dy, dz);
      const b = -(c.x * dx + c.y * dy + c.z * dz) / l, near2 = c.lengthSq() - b * b, R = GLOBE_R - 1;
      return near2 < R * R && b > 0 && b - Math.sqrt(R * R - near2) < l - 0.5;
    };
    const spot = (id: string): (Spot & { depth: number }) | null => {
      const d = dots.get(id);
      if (!d?.shown || covered(d.i)) return null;
      const p = project(pos[d.i * 3], pos[d.i * 3 + 1], pos[d.i * 3 + 2]);
      return p && { x: p.x, y: p.y, r: d.r * pxAt(p.depth), color: d.color, depth: p.depth };
    };
    const pick = () => {
      if (!mouse) return null;
      let best: string | null = null, score = Infinity;
      for (const d of list) {
        const s = spot(d.n.id);
        if (!s) continue;
        const off = Math.hypot(s.x - mouse.x, s.y - mouse.y);
        if (off > Math.max(9, s.r + 5)) continue;
        const k = off + s.depth * 0.05;
        if (k < score) (score = k), (best = d.n.id);
      }
      return best;
    };

    // ---- Mouse ----
    const dom = renderer.domElement;
    let down: { x: number; y: number } | null = null, dragging = false;
    const place = (e: PointerEvent) => { const b = dom.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
    const setHover = (id: string | null) => {
      if (id === hover) return;
      hover = id;
      dom.style.cursor = id ? "pointer" : "grab";
      paintDots();
    };
    dom.style.cursor = "grab";
    const onMove = (e: PointerEvent) => {
      mouse = place(e);
      if (down && Math.hypot(mouse.x - down.x, mouse.y - down.y) > 5) dragging = true;
      dirty = true;
    };
    const onDown = (e: PointerEvent) => ((down = place(e)), (dragging = false), (touched = true), (flight = null));
    const onUp = (e: PointerEvent) => {
      if (down && !dragging && e.button === 0) {
        mouse = place(e);
        const id = pick();
        now.current.onPick(id ? dots.get(id)!.n : null);
        if (id && now.current.view.mode !== "focus") flyTo(id);
      }
      down = null;
      dragging = false;
    };
    const onLeave = () => ((mouse = null), setHover(null));
    const onWheel = () => ((touched = true), (flight = null), (dirty = true));
    dom.addEventListener("pointermove", onMove); dom.addEventListener("pointerdown", onDown); dom.addEventListener("pointerup", onUp); dom.addEventListener("pointerleave", onLeave);
    dom.addEventListener("wheel", onWheel, { passive: true });
    controls.addEventListener("change", () => (dirty = true));

    // ---- One frame ----
    const overlay = (t: number) => {
      const f = front.current;
      if (!f) return;
      const k = Math.min(2, window.devicePixelRatio || 1), fw = Math.round(W * k), fh = Math.round(H * k);
      if (f.width !== fw || f.height !== fh) (f.width = fw), (f.height = fh);
      const c = f.getContext("2d")!;
      c.setTransform(k, 0, 0, k, 0, 0);
      c.clearRect(0, 0, W, H);
      const { view: w, layout, g } = now.current, cache = new Map<string, ReturnType<typeof spot>>();
      const at = (id: string) => { if (!cache.has(id)) cache.set(id, spot(id)); return cache.get(id)!; };
      const mid = project(0, 0, 0) ?? { x: W / 2, y: H / 2, depth: camera.position.length() }, unit = pxAt(mid.depth), dir = camera.position.clone().normalize(), discs = [...DISC].some(isStyle);
      const env: Env = {
        w: W, h: H, t, palette: paletteOf(w.style, g.tint), cx: mid.x, cy: mid.y, unit, squash: discs ? Math.max(0.06, Math.abs(dir.y)) : 1, at,
        world: (x, y) => project(x, y, 12) ?? { x: -999, y: -999 }, ids: list.filter((d) => d.shown).map((d) => d.n.id), links: (id) => near.get(id) ?? [],
        rings: layout.rings.map((r) => ({ ...r, squash: discs ? Math.max(0.06, Math.abs(dir.y)) : 1 })),
        groups: layout.groups.flatMap((q) => { const p = project(q.x, q.y, q.z); return p ? [{ x: p.x, y: p.y, r: q.r * pxAt(p.depth), color: q.color }] : []; }), focus: w.mode === "focus" ? w.focus : null,
      };
      // Names: groups, then the important, the near and the pointed-at dots, never on top of each other.
      const taken: { x: number; y: number; w: number; h: number }[] = [], free = (x: number, y: number, bw: number) => taken.every((b) => x > b.x + b.w || x + bw < b.x || y - 10 > b.y + b.h || y + 10 < b.y);
      if (g.show_labels || w.mode === "cluster")
        for (const q of layout.groups) {
          const facing = !isStyle("planet") || (q.x * dir.x + q.y * dir.y + q.z * dir.z) / Math.hypot(q.x, q.y, q.z) > 0.1;
          const p = facing && project(q.x, q.y + (w.mode === "cluster" ? q.r + 3 : isStyle("solar") ? q.r + 4 : isStyle("galaxy") ? 4 : 0), q.z);
          if (p && free(p.x - 50, p.y, 100)) taken.push(tag(c, `${q.label} (${q.count})`, p.x, p.y, { color: "#ffffff", bold: true, dot: q.color, size: w.mode === "cluster" ? 12 : 11 }));
        }
      const wanted = list
        .filter((d) => d.shown && !d.dim)
        .map((d) => ({ d, s: at(d.n.id) }))
        .filter((x): x is { d: Dot; s: NonNullable<ReturnType<typeof spot>> } => !!x.s && x.s.x > 0 && x.s.x < W && x.s.y > 0 && x.s.y < H)
        .map((x) => ({ ...x, top: x.d.n.id === hover || x.d.n.id === w.selected || !!w.match || !!w.path || (w.mode === "focus" && x.d.n.id === w.focus) }))
        .filter((x) => x.top || (g.show_labels && (NAMED.has(x.d.n.type) || x.s.r > 12 || (!!hover && x.d.n.id !== hover))))
        .sort((a, b) => Number(b.d.n.id === hover) - Number(a.d.n.id === hover) || Number(b.top) - Number(a.top) || a.s.depth - b.s.depth)
        .slice(0, 40);
      for (const x of wanted) {
        const px = x.s.x + x.s.r + 5, bw = 14 + x.d.n.label.length * 6.2;
        if (x.d.n.id === hover || free(px, x.s.y, bw)) taken.push(tag(c, x.d.n.label, px, x.s.y, { align: "left", strong: x.top, color: x.top ? "#ffffff" : "#e2dbff", size: x.d.n.id === hover ? 12 : 11 }));
      }
      director.draw(c, env, t, "both");
    };
    let loop = 0, last = 0, pickAt = 0;
    const frame = () => {
      loop = requestAnimationFrame(frame);
      const t = seconds(), { g } = now.current, alive = director.tick(t, g.motion), still = g.motion === "off" && !director.testing;
      const growing = t - born < 1.2;
      if (still && !dirty && !alive && !flight && !moving && !growing) return void controls.update();
      if (t - last < 1 / FPS[g.quality] - 0.004) return;
      const dt = Math.min(0.1, t - last);
      last = t;
      dirty = false;
      if (moving) {
        moveAt ||= t;
        const at = g.motion === "off" ? 1 : Math.min(1, (t - moveAt) / MOVE), k = glide(at);
        moving = at < 1;
        for (let i = 0; i < pos.length; i++) pos[i] = from[i] + (to[i] - from[i]) * k;
        geo.attributes.position.needsUpdate = true;
        paintLines();
      }
      if (flight) {
        flight.t0 ||= t;
        const k = Math.min(1, (t - flight.t0) / MOVE), e = glide(k);
        camera.position.lerpVectors(flight.from, flight.to, e);
        controls.target.lerpVectors(flight.aim0, flight.aim1, e);
        if (k >= 1) flight = null;
      }
      const idle = !touched && !still && !flight;
      controls.autoRotate = idle && !isLogo();
      if (idle && isLogo()) {
        // The raccoon only sways a little.
        const d = camera.position.distanceTo(controls.target), a = Math.sin(t * 0.22) * 0.24, u = 0.04 + Math.sin(t * 0.17) * 0.07;
        v.set(Math.sin(a) * Math.cos(u), Math.sin(u), Math.cos(a) * Math.cos(u)).multiplyScalar(d).add(controls.target);
        camera.position.lerp(v, Math.min(1, dt * 1.6));
      }
      controls.update(dt);
      camera.updateMatrixWorld();
      if (mouse && !down && t - pickAt > 0.05) (pickAt = t), setHover(pick());
      const T = still ? 30 : g.motion === "calm" ? t * 0.5 : t;
      uni.uT.value = T;
      uni.uGrow.value = g.motion === "off" ? 1 : glide(Math.min(1, (t - born) / 1.1));
      art?.tick(T, director.face(t), g);
      if (sky) {
        sky.position.copy(camera.position);
        sky.rotation.y = T * 0.004;
        const m = (sky.children[1] as THREE.Points).material as THREE.ShaderMaterial;
        m.uniforms.uT.value = T;
      }
      scene.traverse((o: any) => { if (o.isPoints && o.material.uniforms?.uO) o.material.uniforms.uPx.value = uni.uPx.value; });
      renderer.render(scene, camera);
      overlay(t);
    };
    const size = new ResizeObserver(resize);
    size.observe(el);

    return {
      start: () => { setData(); setLook(); move(); pos.set(to); moving = false; paintDots(); recenter(true); born = seconds(); loop = requestAnimationFrame(frame); },
      setData, setLook, move, paintDots, recenter, flyTo,
      shown: (id: string) => !!spot(id),
      debug: { renderer, camera, controls, scene, spot },
      stop: () => {
        cancelAnimationFrame(loop);
        size.disconnect();
        dom.removeEventListener("pointermove", onMove); dom.removeEventListener("pointerdown", onDown); dom.removeEventListener("pointerup", onUp); dom.removeEventListener("pointerleave", onLeave);
        dom.removeEventListener("wheel", onWheel);
        controls.dispose();
        art?.dispose();
        disposeAll(scene);
        renderer.dispose();
        renderer.forceContextLoss();
        dom.remove();
      },
    };
  }

  useEffect(() => {
    const w = build(box.current!);
    world.current = w;
    w.start();
    if (import.meta.env.DEV) (window as any).__brimtailSpace = { ...w.debug, director }; // test hook in dev only
    return () => {
      world.current = null;
      w.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New data, a new arrangement, or new filters: change the scene in place.
  const last = useRef({ data, layout, key: "" });
  useEffect(() => {
    const w = world.current, was = last.current, key = `${view.mode}|${view.style}|${view.clusterBy}|${view.focus}|${view.depth}`;
    last.current = { data, layout, key };
    if (!w || !was.key) return;
    if (was.data !== data) w.setData();
    if (was.layout !== layout) (w.setLook(), w.move());
    w.paintDots();
    if (was.key !== key) w.recenter();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, layout]);
  useEffect(() => world.current?.setLook(), [g.quality, g.tint, view.style, view.mode, view.focus]);
  useEffect(() => world.current?.paintDots(), [view, g]);

  useImperativeHandle(handle, () => ({
    recenter: () => world.current?.recenter(),
    flyTo: (id) => world.current?.flyTo(id),
    relayout: () => world.current?.recenter(),
    test: () => {
      world.current?.recenter();
      director.test(seconds() + 1, testDots(data.nodes, (id) => !!world.current?.shown(id)));
    },
    stopTest: () => director.stopTest(),
  }));

  return (
    <>
      <div ref={box} className="absolute inset-0" />
      <canvas ref={front} className="pointer-events-none absolute inset-0 h-full w-full" />
    </>
  );
}
