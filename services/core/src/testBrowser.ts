// The agents' test browser: a private web view inside the Brimtail window, one per agent and project, so
// both Claude and Codex can really open a page, click, type, look and read errors. The desktop app
// holds the views (test_browser.rs); this file decides what may be opened and does the steps.
//   - Only the project's own pages and local test servers. No other websites.
//   - Nothing is kept: closing a view (end of the agent's run, 10 idle minutes, emergency stop) wipes it.
//     Only screenshots an agent saves on purpose stay, in the project's Artifacts.
//   - The browsers installed on this PC are never opened or read.
import type { Readable, Writable } from "node:stream";
import { conflict, invalid, StudioError } from "./errors.js";
import { USER, type Studio } from "./studio.js";
import { getProject } from "./domains/projects.js";
import { shareArtifact } from "./domains/artifacts.js";
import { findPages, pagePort, testPageUrl } from "./domains/pageServer.js";
import { previewPort, previewStatus } from "./domains/preview.js";

/** What the desktop app does for us (tests put their own in place). */
export interface BrowserHost {
  open(view: string, internet: boolean, events: string[]): Promise<void>;
  cdp(view: string, method: string, params?: Record<string, unknown>): Promise<any>;
  close(view: string): Promise<void>;
  onEvent: ((view: string, event: string, params: any) => void) | null;
}

const EVENTS = ["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded", "Page.javascriptDialogOpening", "Page.frameStartedLoading", "Page.frameStoppedLoading", "Page.loadEventFired"];
const CALL_MS = 20_000;
const IDLE_MS = 10 * 60_000;
const MAX_IMAGES = 3;
const NAME: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** Talks to the desktop app over the pipes it started this process with (no port, nothing on disk). */
export function shellHost(input: Readable, output: Writable): BrowserHost {
  let n = 0;
  let buf = "";
  const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  const host: BrowserHost = {
    onEvent: null,
    open: (view, internet, events) => ask({ op: "open", view, internet, events }, 45_000),
    cdp: (view, method, params) => ask({ op: "cdp", view, method, params: params ?? {} }),
    close: (view) => ask({ op: "close", view }),
  };
  function ask(cmd: Record<string, unknown>, ms = CALL_MS): Promise<any> {
    const id = ++n;
    return new Promise((ok, no) => {
      const t = setTimeout(() => {
        waiting.delete(id);
        no(new Error(`The test browser didn't answer (${cmd.method ?? cmd.op})`));
      }, ms);
      t.unref?.();
      waiting.set(id, { ok: (v) => (clearTimeout(t), ok(v)), no: (e) => (clearTimeout(t), no(e)) });
      output.write(`BRIMTAIL_BROWSER ${JSON.stringify({ id, ...cmd })}\n`);
    });
  }
  output.on("error", () => {}); // the app is closing
  input.setEncoding("utf8");
  input.on("data", (d: string) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.event) host.onEvent?.(m.view, m.event, m.params);
      else {
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.ok) w?.ok(m.result);
        else w?.no(new Error(String(m.error ?? "The test browser failed")));
      }
    }
  });
  return host;
}

export const SIZES: Record<string, [number, number]> = { phone: [390, 844], tablet: [820, 1180], desktop: [1280, 800] };

export interface Step {
  action: "click" | "type" | "press" | "hover" | "wait" | "scroll" | "reload" | "back" | "size" | "theme" | "script" | "screenshot";
  on?: string;
  css?: string;
  nth?: number;
  value?: string;
}

interface View {
  id: string;
  projectId: string;
  /** "claude", "codex", or a worker's name: everyone has a view of their own. */
  agent: string;
  size: [number, number];
  touch: boolean;
  loading: boolean;
  /** Errors and warnings since they were last given to the agent. */
  console: string[];
  dialogs: string[];
  doing: string;
  usedAt: number;
  frame: { data: string; at: number } | null;
  title: string;
  url: string;
  queue: Promise<unknown>;
}

let host: BrowserHost | null = null;
let corePort = 0;
let counter = 0;
const views = new Map<string, View>();
const key = (projectId: string, agent: string) => `${projectId}:${agent}`;

export function setBrowserHost(h: BrowserHost | null) {
  host = h;
  views.clear();
  if (h) h.onEvent = onEvent;
}
export const setCorePort = (p: number) => void (corePort = p);
export const browserAvailable = () => !!host;

function note(v: View, line: string) {
  const t = line.replace(/\s+/g, " ").trim().slice(0, 400);
  if (t && !v.console.includes(t)) v.console.push(t);
  if (v.console.length > 30) v.console.shift();
}

function onEvent(id: string, event: string, p: any) {
  const v = [...views.values()].find((x) => x.id === id);
  if (!v) return;
  if (event === "Page.frameStartedLoading") v.loading = true;
  else if (event === "Page.frameStoppedLoading") v.loading = false; // also when a link was refused
  else if (event === "Page.loadEventFired") {
    v.loading = false;
  } else if (event === "Runtime.exceptionThrown") note(v, `error: ${p?.exceptionDetails?.exception?.description ?? p?.exceptionDetails?.text ?? "unknown"}`);
  else if (event === "Runtime.consoleAPICalled") {
    if (["error", "warning", "assert"].includes(p?.type)) note(v, `${p.type}: ${(p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")}`);
  } else if (event === "Log.entryAdded") {
    const e = p?.entry ?? {};
    if (/ERR_PROXY_CONNECTION_FAILED/.test(e.text ?? "")) note(v, `not loaded (this browser has no internet, only local files): ${e.url ?? ""}`);
    else if (e.level === "error" && !/\/favicon\.ico$/.test(e.url ?? "")) note(v, `error: ${e.text ?? ""}${e.url ? ` (${e.url})` : ""}`);
  } else if (event === "Page.javascriptDialogOpening") {
    v.dialogs.push(`${p?.type}: ${String(p?.message ?? "").slice(0, 300)}`);
    void host?.cdp(v.id, "Page.handleJavaScriptDialog", { accept: true, promptText: p?.defaultPrompt ?? "" }).catch(() => {});
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Local, and not Brimtail itself or another project's page. */
export function assertAllowed(projectId: string, raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw invalid("That isn't a web address. Pass a page in the project (for example index.html) or a local address.");
  }
  if (!/^https?:$/.test(u.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) throw invalid("The test browser only opens this project's own pages and local addresses (localhost), not other websites.");
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  if (port === corePort) throw invalid("That address belongs to Brimtail itself.");
  const owner = pagePort(port) ?? previewPort(port);
  if (owner && owner !== projectId) throw invalid("That address belongs to another project.");
  return u;
}

const js = async (v: View, expression: string, gesture = false) => {
  const r = await host!.cdp(v.id, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: gesture });
  if (r?.exceptionDetails) throw invalid(`The page threw an error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 600));
  return r?.result?.value;
};

/** Waits until the page has loaded and stopped jumping between addresses. */
async function settle(v: View, ms = 10_000) {
  await sleep(120);
  const end = Date.now() + ms;
  while (v.loading && Date.now() < end) await sleep(60);
}

async function setSize(v: View, value: string) {
  const m = /^(\d{2,4})\s*x\s*(\d{2,4})$/i.exec(value.trim());
  const s = m ? ([Number(m[1]), Number(m[2])] as [number, number]) : SIZES[value.trim().toLowerCase()];
  if (!s || s[0] < 200 || s[0] > 2560 || s[1] < 200 || s[1] > 2560) throw invalid("size: phone, tablet, desktop, or width x height like 390x844 (200 to 2560)");
  v.size = s;
  v.touch = s[0] < 900;
  await host!.cdp(v.id, "Emulation.setDeviceMetricsOverride", { width: s[0], height: s[1], deviceScaleFactor: 1, mobile: v.touch });
  await host!.cdp(v.id, "Emulation.setTouchEmulationEnabled", { enabled: v.touch, maxTouchPoints: v.touch ? 5 : 1 });
}

async function setTheme(v: View, value: string) {
  if (!["light", "dark"].includes(value)) throw invalid("theme: light or dark");
  await host!.cdp(v.id, "Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
}

/** Runs in the page: finds one element by its visible name or a CSS selector. */
export const FIND = `(q) => {
  const seen = (e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== "hidden" && c.display !== "none"; };
  const clean = (t) => String(t ?? "").replace(/\\s+/g, " ").trim();
  const name = (e) => clean(e.getAttribute("aria-label") || (e.labels && e.labels[0] && e.labels[0].innerText) || (/^(input|textarea|select)$/i.test(e.tagName) ? (/^(button|submit|reset)$/.test(e.type) ? e.value : e.placeholder || e.name || e.id) : e.innerText) || e.alt || e.title);
  let list;
  if (q.css) { try { list = [...document.querySelectorAll(q.css)]; } catch { return { error: "That CSS selector isn't valid: " + q.css }; } }
  else {
    const want = clean(q.on).toLowerCase();
    const ctl = [...document.querySelectorAll("a,button,input,select,textarea,summary,label,[role],[onclick],[tabindex],[contenteditable=true]")].filter(seen);
    list = ctl.filter((e) => name(e).toLowerCase() === want);
    if (!list.length) list = ctl.filter((e) => name(e).toLowerCase().includes(want));
    if (!list.length) list = [...document.querySelectorAll("body *")].filter((e) => seen(e) && clean(e.innerText).toLowerCase().includes(want) && ![...e.children].some((c) => clean(c.innerText).toLowerCase().includes(want)));
  }
  // Typing goes into the field itself, never into its label.
  if (q.field) list = [...new Set(list.map((e) => (e.tagName === "LABEL" && e.control) || e))];
  const total = list.length, vis = list.filter(seen), e = vis[q.nth || 0];
  if (!e) return { error: (total ? (vis.length ? "Only " + vis.length + " match" : "It's there but not visible") : "Nothing on the page matches") + ": " + (q.css || '"' + q.on + '"') };
  e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  window.__brimtailEl = e;
  return { x, y, tag: e.tagName.toLowerCase(), type: e.type || "", matches: vis.length, disabled: !!e.disabled,
    covered: top && top !== e && !e.contains(top) && !top.contains(e) && !(e.labels && [...e.labels].some((l) => l.contains(top))) ? top.tagName.toLowerCase() + (top.id ? "#" + top.id : top.className && typeof top.className === "string" ? "." + top.className.split(" ")[0] : "") : null };
}`;

/** Runs in the page: what's on it, short enough to read every time. */
const DESCRIBE = `(() => {
  const seen = (e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== "hidden"; };
  const clean = (t) => String(t ?? "").replace(/\\s+/g, " ").trim();
  const controls = [], count = {};
  for (const e of document.querySelectorAll("a[href],button,input,select,textarea,summary,[role=button],[role=tab],[role=checkbox],[role=switch]")) {
    if (!seen(e)) continue;
    const kind = e.getAttribute("role") || (e.tagName === "INPUT" ? e.type : e.tagName === "A" ? "link" : e.tagName.toLowerCase());
    const n = clean(e.getAttribute("aria-label") || (e.labels && e.labels[0] && e.labels[0].innerText) || e.innerText || e.value || e.placeholder || e.title || e.id).slice(0, 60);
    const st = [e.disabled && "disabled", (e.checked || e.getAttribute("aria-pressed") === "true" || e.getAttribute("aria-selected") === "true") && "on", /^(input|textarea|select)$/i.test(e.tagName) && !/^(password|button|submit|checkbox|radio)$/.test(e.type) && e.value && 'value "' + clean(e.value).slice(0, 40) + '"'].filter(Boolean).join(", ");
    const line = kind + ' "' + n + '"' + (st ? " (" + st + ")" : "");
    count[line] = (count[line] || 0) + 1;
    if (count[line] === 1) controls.push(line);
  }
  const text = clean(document.body ? document.body.innerText : "");
  const d = document.documentElement;
  return { title: document.title, url: location.href, text, controls: controls.map((l) => count[l] > 1 ? l + " x" + count[l] : l), wide: d.scrollWidth > d.clientWidth + 1 ? d.scrollWidth - d.clientWidth : 0, tall: d.scrollHeight > innerHeight + 1 ? d.scrollHeight : 0, scrolled: Math.round(scrollY) };
})()`;

async function find(v: View, st: Step) {
  if (!st.on && !st.css) throw invalid(`${st.action}: say which element, with on (its visible text or label) or css`);
  const r = await js(v, `(${FIND})(${JSON.stringify({ on: st.on, css: st.css, nth: st.nth, field: st.action === "type" })})`);
  if (!r || r.error) throw invalid(r?.error ?? "The page isn't ready");
  return r as { x: number; y: number; tag: string; type: string; matches: number; disabled: boolean; covered: string | null };
}

async function tap(v: View, x: number, y: number) {
  if (v.touch) {
    await host!.cdp(v.id, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await host!.cdp(v.id, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return;
  }
  await host!.cdp(v.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await host!.cdp(v.id, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await host!.cdp(v.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

const KEYS: Record<string, [string, number, string?]> = {
  enter: ["Enter", 13, "\r"], tab: ["Tab", 9], escape: ["Escape", 27], esc: ["Escape", 27], space: [" ", 32, " "], backspace: ["Backspace", 8], delete: ["Delete", 46],
  up: ["ArrowUp", 38], down: ["ArrowDown", 40], left: ["ArrowLeft", 37], right: ["ArrowRight", 39], arrowup: ["ArrowUp", 38], arrowdown: ["ArrowDown", 40], arrowleft: ["ArrowLeft", 37], arrowright: ["ArrowRight", 39],
  home: ["Home", 36], end: ["End", 35], pageup: ["PageUp", 33], pagedown: ["PageDown", 34],
};

/** "Enter", "a", "Shift+Tab", "Ctrl+A" */
export function keyEvent(value: string) {
  const parts = value === "+" || value === " " ? [value] : value.split("+").map((x) => x.trim());
  const last = parts.pop() ?? "";
  let modifiers = 0;
  for (const m of parts) {
    const bit = { alt: 1, ctrl: 2, control: 2, meta: 4, win: 4, shift: 8 }[m.toLowerCase()];
    if (!bit) throw invalid(`Unknown key: ${value}`);
    modifiers |= bit;
  }
  const k = KEYS[last.toLowerCase()] ?? (last === " " ? KEYS.space : null);
  const fn = /^f([1-9]|1[0-2])$/i.exec(last);
  if (k) return { modifiers, key: k[0], code: k[0] === " " ? "Space" : k[0], windowsVirtualKeyCode: k[1], ...(k[2] && !(modifiers & 7) ? { text: k[2] } : {}) };
  if (fn) return { modifiers, key: last.toUpperCase(), code: last.toUpperCase(), windowsVirtualKeyCode: 111 + Number(fn[1]) };
  if ([...last].length !== 1) throw invalid(`Unknown key: ${value}. Examples: Enter, Tab, Escape, Space, Up, a, Shift+Tab, Ctrl+A`);
  const up = last.toUpperCase();
  const code = /[A-Z]/.test(up) ? `Key${up}` : /\d/.test(up) ? `Digit${up}` : "";
  return { modifiers, key: modifiers & 8 ? up : last, code, windowsVirtualKeyCode: up.charCodeAt(0), ...(modifiers & 7 ? {} : { text: modifiers & 8 ? up : last }) };
}

async function capture(v: View, format: "png" | "jpeg", quality?: number): Promise<string> {
  const r = await host!.cdp(v.id, "Page.captureScreenshot", { format, ...(quality ? { quality } : {}), captureBeyondViewport: false });
  return String(r?.data ?? "");
}

/** Does one step; returns a short note (or a picture). */
async function step(s: Studio, v: View, st: Step, taskId: string | undefined, images: string[]): Promise<string | null> {
  const val = st.value ?? "";
  switch (st.action) {
    case "click":
    case "hover": {
      const e = await find(v, st);
      if (e.disabled) throw invalid("That element is disabled, so it can't be clicked");
      if (st.action === "hover") {
        await host!.cdp(v.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: e.x, y: e.y });
        return null;
      }
      if (e.covered) throw invalid(`Something covers it (${e.covered}), so a person couldn't click it either`);
      if (e.tag === "option") throw invalid('Use action "type" on the select box, with the option\'s text as value');
      await tap(v, e.x, e.y);
      return e.matches > 1 && !st.nth ? `${e.matches} elements match; clicked the first (use nth for another)` : null;
    }
    case "type": {
      const e = await find(v, st);
      if (e.disabled) throw invalid("That field is disabled");
      if (e.tag === "select" || (e.tag === "input" && /^(range|date|time|month|week|color|datetime-local)$/.test(e.type))) {
        const ok = await js(
          v,
          `((v) => { const e = window.__brimtailEl; if (e.tagName === "SELECT") { const o = [...e.options].find((o) => o.text.trim().toLowerCase() === v.trim().toLowerCase() || o.value === v); if (!o) return false; e.value = o.value; } else Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, v); e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); return true; })(${JSON.stringify(val)})`,
          true,
        );
        if (!ok) throw invalid(`No option called "${val}"`);
        return null;
      }
      await js(v, `(() => { const e = window.__brimtailEl; e.focus(); if (e.select) e.select(); else if (e.isContentEditable) getSelection().selectAllChildren(e); })()`, true);
      if (val) await host!.cdp(v.id, "Input.insertText", { text: val });
      else await press(v, "Delete");
      return null;
    }
    case "press":
      if (st.on || st.css) {
        await find(v, st);
        await js(v, "window.__brimtailEl.focus()", true);
      }
      await press(v, val);
      return null;
    case "wait": {
      const ms = /^\d+$/.test(val.trim()) ? Math.min(Number(val), 15_000) : 0;
      if (ms || !val.trim()) {
        await sleep(ms || 500);
        return null;
      }
      for (const end = Date.now() + 10_000; Date.now() < end; await sleep(150))
        if (await js(v, `document.body.innerText.replace(/\\s+/g, " ").toLowerCase().includes(${JSON.stringify(val.replace(/\s+/g, " ").toLowerCase())})`)) return null;
      throw invalid(`"${val}" didn't appear within 10 seconds`);
    }
    case "scroll":
      if (st.on || st.css) await find(v, st);
      else await js(v, `scrollBy({ top: ${Number(val) || Math.round(v.size[1] * 0.8)}, behavior: "instant" })`);
      return null;
    case "reload":
      v.loading = true;
      await host!.cdp(v.id, "Page.reload", { ignoreCache: true });
      return null;
    case "back":
      await js(v, "history.back()", true);
      return null;
    case "size":
      await setSize(v, val);
      return null;
    case "theme":
      await setTheme(v, val.toLowerCase());
      return null;
    case "script": {
      const out = await js(v, val, true);
      return `result: ${(JSON.stringify(out) ?? "undefined").slice(0, 4000)}`;
    }
    case "screenshot": {
      if (images.length >= MAX_IMAGES) throw invalid(`At most ${MAX_IMAGES} screenshots in one call`);
      const data = await capture(v, "png");
      images.push(data);
      if (!val.trim()) return null;
      const a = shareArtifact(s, v.projectId, { title: val.trim().slice(0, 200), kind: "screenshot", task_id: taskId ?? null, data_base64: data, filename: "screenshot.png", note: `${v.size[0]} x ${v.size[1]}, taken in the test browser`, from_browser: true }, { actor: /^codex/i.test(v.agent) ? "codex" : "claude", sessionId: null });
      return `saved as artifact ${a.id}`;
    }
  }
}

async function press(v: View, value: string) {
  const k = keyEvent(value);
  await host!.cdp(v.id, "Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...k });
  await host!.cdp(v.id, "Input.dispatchKeyEvent", { type: "keyUp", modifiers: k.modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
}

/** Rows of the same thing ("Card 1", "Card 2"...) become one line. */
export function shortList(lines: string[]): string[] {
  const groups = new Map<string, string[]>();
  for (const l of lines) {
    const k = l.replace(/\d+/g, "#");
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  const out = [...groups.values()].flatMap((g) => (g.length < 4 ? g : [`${g[0]} … ${g.at(-1)} (${g.length} like this)`]));
  return out.length > 40 ? [...out.slice(0, 40), `and ${out.length - 40} more`] : out;
}

async function describe(v: View, full = false) {
  const d = await js(v, DESCRIBE);
  v.title = d.title;
  v.url = d.url;
  // It followed a link to somewhere it may not be.
  try {
    if (d.url !== "about:blank") assertAllowed(v.projectId, d.url);
  } catch (e) {
    await host!.cdp(v.id, "Page.navigate", { url: "about:blank" }).catch(() => {});
    throw e;
  }
  const problems = v.console.splice(0);
  const dialogs = v.dialogs.splice(0);
  const max = full ? 6000 : 1500;
  return {
    title: d.title,
    url: d.url,
    size: `${v.size[0]}x${v.size[1]}`,
    text: d.text.length > max ? `${d.text.slice(0, max)}… (${d.text.length} characters)` : d.text,
    controls: shortList(d.controls),
    ...(d.wide ? { too_wide: `The page is ${d.wide}px wider than the screen (it scrolls sideways)` } : {}),
    ...(d.tall ? { page_height: d.tall, scrolled_to: d.scrolled } : {}),
    console: problems.length ? problems : "no errors",
    ...(dialogs.length ? { dialogs_accepted: dialogs } : {}),
  };
}

/** One at a time per view; plain errors instead of internal ones. */
function run<T>(s: Studio, v: View, doing: string, fn: () => Promise<T>): Promise<T> {
  const p = v.queue.then(async () => {
    if (s.isHalted()) throw conflict("The studio is stopped by the user");
    v.doing = doing;
    v.usedAt = Date.now();
    s.emit({ topic: "browser", project_id: v.projectId });
    try {
      return await fn();
    } catch (e: any) {
      if (e instanceof StudioError) throw e;
      throw conflict(`The test browser had a problem: ${String(e?.message ?? e).slice(0, 300)}. Open the page again with browser_open.`);
    } finally {
      v.usedAt = Date.now();
      v.doing = "";
      v.frame = null;
      s.emit({ topic: "browser", project_id: v.projectId });
    }
  });
  v.queue = p.catch(() => {});
  return p;
}

function needHost() {
  if (!host) throw conflict("The test browser only works inside the Brimtail Studio app, which isn't what's running here.");
}

export async function openBrowser(s: Studio, projectId: string, agent: string, args: { page?: string; size?: string; theme?: string }) {
  needHost();
  if (!getProject(s, projectId).root_path) throw invalid("This project has no folder, so there's nothing to open");
  let url: string;
  const want = args.page?.trim();
  if (want && /^[a-z][a-z0-9+.-]*:\/\//i.test(want)) url = want;
  else if (want) url = await testPageUrl(s, projectId, want);
  else {
    const st = previewStatus(s, projectId);
    const page = findPages(s, projectId, 1)[0];
    if (st.running && st.url) url = st.url;
    else if (page) url = await testPageUrl(s, projectId, page);
    else throw invalid("This project has no HTML page yet. Pass page: a file in the project, or your local server's address.");
  }
  assertAllowed(projectId, url);
  const k = key(projectId, agent);
  let v = views.get(k);
  if (!v) {
    v = { id: `b${++counter}`, projectId, agent, size: SIZES.desktop, touch: false, loading: false, console: [], dialogs: [], doing: "", usedAt: Date.now(), frame: null, title: "", url: "", queue: Promise.resolve() };
    views.set(k, v);
    const view = v;
    view.queue = (async () => {
      await host!.open(view.id, !!s.getSettings().codex_network, EVENTS);
      for (const d of ["Page", "Runtime", "Log"]) await host!.cdp(view.id, `${d}.enable`);
      await host!.cdp(view.id, "Emulation.setFocusEmulationEnabled", { enabled: true });
      await setSize(view, "desktop");
    })();
    try {
      await view.queue;
    } catch (e: any) {
      closeView(k);
      throw conflict(`The test browser couldn't start: ${String(e?.message ?? e).slice(0, 300)}`);
    }
  }
  const view = v;
  return run(s, view, `opening ${want ?? "the page"}`, async () => {
    if (args.size) await setSize(view, args.size);
    if (args.theme) await setTheme(view, args.theme.toLowerCase());
    view.console = [];
    view.loading = true;
    const r = await host!.cdp(view.id, "Page.navigate", { url });
    if (r?.errorText) throw invalid(`The page didn't open: ${r.errorText}. If it needs a server, is that running?`);
    await settle(view);
    return describe(view, true);
  });
}

export async function browserSteps(s: Studio, projectId: string, agent: string, args: { steps: Step[]; task_id?: string }) {
  needHost();
  const v = views.get(key(projectId, agent));
  if (!v) throw conflict("No page is open. Use browser_open first.");
  const images: string[] = [];
  const done: string[] = [];
  let failed: string | null = null;
  const page = await run(s, v, "", async () => {
    for (const [i, st] of args.steps.entries()) {
      v.doing = `${st.action}${st.on ? ` "${st.on.slice(0, 60)}"` : st.css ? ` ${st.css.slice(0, 60)}` : st.value && st.action !== "script" ? ` ${st.value.slice(0, 60)}` : ""}`;
      s.emit({ topic: "browser", project_id: projectId });
      try {
        const r = await step(s, v, st, args.task_id, images);
        if (r) done.push(`${i + 1}. ${st.action}: ${r}`);
        await settle(v);
      } catch (e: any) {
        // The steps after it would run on the wrong page: stop here and show what's on screen.
        failed = `Step ${i + 1} (${st.action}) failed: ${e?.message ?? e}. ${i ? `Steps 1-${i} were done. ` : ""}The rest wasn't run.`;
        break;
      }
    }
    return describe(v);
  });
  return { ...(failed ? { failed } : { ok: true }), ...(done.length ? { notes: done } : {}), page, ...(images.length ? { __images: images } : {}) };
}

function closeView(k: string) {
  const v = views.get(k);
  if (!v) return false;
  views.delete(k);
  void host?.close(v.id).catch(() => {});
  return true;
}

/** The agent is done with it, or its run ended: the view and everything in it is gone. */
export function closeBrowser(s: Studio, projectId: string, agent: string) {
  const was = closeView(key(projectId, agent));
  if (was) s.emit({ topic: "browser", project_id: projectId });
  return { closed: was };
}

export function closeAllBrowsers(s?: Studio) {
  const n = views.size;
  for (const [k, v] of [...views]) {
    closeView(k);
    s?.emit({ topic: "browser", project_id: v.projectId });
  }
  return n;
}

/** Closes views nobody has used for a while. */
export function closeIdleBrowsers(s: Studio, at = Date.now()) {
  for (const [k, v] of [...views])
    if (at - v.usedAt > IDLE_MS) {
      closeView(k);
      s.emit({ topic: "browser", project_id: v.projectId });
    }
}

/** For you to watch: what each agent's view shows right now. */
export async function browserStatus(s: Studio, projectId: string, withPicture = true) {
  getProject(s, projectId);
  const mine = [...views.values()].filter((v) => v.projectId === projectId);
  return {
    available: browserAvailable(),
    views: await Promise.all(
      mine.map(async (v) => {
        if (withPicture && v.url && (!v.frame || Date.now() - v.frame.at > 700)) {
          try {
            v.frame = { data: await capture(v, "jpeg", 60), at: Date.now() };
          } catch {}
        }
        return { agent: v.agent, name: NAME[v.agent] ?? v.agent, title: v.title, url: v.url.replace(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/, "") || "/", width: v.size[0], height: v.size[1], doing: v.doing, used_at: new Date(v.usedAt).toISOString(), picture: withPicture && v.frame ? `data:image/jpeg;base64,${v.frame.data}` : null };
      }),
    ),
  };
}

/** You close an agent's view yourself (it can open a new one). */
export const userCloseBrowser = (s: Studio, projectId: string, agent: string) => {
  s.log(USER, projectId, "browser.close", null, { agent });
  return closeBrowser(s, projectId, agent);
};
