// Browser preview for web projects: runs the project's dev server command (set by you) in the project
// folder, finds the local address it prints, and the Preview page shows that page live.
// Only local addresses (localhost / 127.0.0.1) can be previewed. Stopped by the emergency stop and on exit.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cleanupLeftovers, killPids, listProcesses, trackTree } from "../procs.js";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { forbidden, invalid } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject, updateProject } from "./projects.js";
import { closeAllPages, closePage, pageStatus } from "./pageServer.js";

export interface PreviewConfig {
  /** e.g. "npm run dev". Empty = you run the server yourself and only set the address. */
  command: string;
  /** e.g. "http://localhost:5173". Empty = taken from the server's output. */
  url: string;
}
export const DEFAULT_PREVIEW: PreviewConfig = { command: "", url: "" };

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[^\s]*)?$/i;
const FOUND = /(https?:\/\/(?:localhost|127\.0\.0\.1|\[::1?\]|0\.0\.0\.0):\d{2,5}[^\s'"`)\]]*)/i;

export function getPreviewConfig(s: Studio, projectId: string): PreviewConfig {
  return { ...DEFAULT_PREVIEW, ...((getProject(s, projectId).settings as any)?.preview ?? {}) };
}

export function updatePreviewConfig(s: Studio, projectId: string, patch: Partial<PreviewConfig>, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can set the preview command");
  const p = getProject(s, projectId);
  const next = { ...getPreviewConfig(s, projectId), ...patch };
  next.command = String(next.command ?? "").trim().slice(0, 500);
  next.url = String(next.url ?? "").trim();
  if (next.url && !LOCAL.test(next.url)) throw invalid("Only local addresses can be previewed (http://localhost:… or http://127.0.0.1:…)");
  updateProject(s, projectId, { settings: { ...p.settings, preview: next } }, a);
  s.emit({ topic: "preview", project_id: projectId });
  return next;
}

interface Running {
  proc: ChildProcess;
  command: string;
  url: string | null;
  log: string[];
  started_at: string;
  exit: number | null;
  /** Why it probably stopped, in plain words (set when it exits with an error). */
  hint: string | null;
  /** You pressed Stop (so its exit code isn't an error). */
  stoppedByUser: boolean;
  /** When this run printed its address, i.e. when the server was actually up. */
  urlFoundAt: string | null;
  /** Every process this run started (PowerShell and what it launched), with start times, so Stop and
   *  closing Brimtail can end all of them, and a restart can clean up any that survived. */
  pids: Map<number, string>;
  /** The server is running but its page doesn't answer (shown while it runs). */
  problem: string | null;
}

/** Looks at the folder, the command and the output to explain a failed start. */
export function diagnose(root: string, command: string, log: string[]): string | null {
  const out = log.join("\n");
  const has = (f: string) => fs.existsSync(path.join(root, f));
  const npm = /^\s*(npm|pnpm|yarn|npx)\b/i.test(command);
  if (npm && !has("package.json")) {
    const py = fs.readdirSync(root).some((f) => f.endsWith(".py"));
    const html = has("index.html");
    return `There's no package.json in this folder, so it isn't an npm project and "${command}" can't run here.${html ? ' It has an index.html: try "python -m http.server 8000" to serve it.' : py ? " It looks like a Python project: if it has a web server, use its command instead (for example python app.py)." : ""}`;
  }
  if (npm && has("package.json")) {
    const script = /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?([\w:-]+)/i.exec(command)?.[1];
    try {
      const scripts = Object.keys(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {});
      if (script && !["install", "i", "start", "test"].includes(script) && !scripts.includes(script))
        return `package.json has no "${script}" script. Scripts it has: ${scripts.length ? scripts.join(", ") : "none"}.`;
    } catch {}
    if (!has("node_modules") && /cannot find module|not recognized|ERR_MODULE_NOT_FOUND|command not found/i.test(out)) return `The project's packages aren't installed yet: run "npm install" in the Terminal first.`;
  }
  if (/EADDRINUSE|address already in use/i.test(out)) return "That port is already in use: another server (maybe an earlier one) is still running. Stop it, or type that server's address instead.";
  if (/is not recognized as (the name of )?a cmdlet|is not recognized as an internal or external command|CommandNotFoundException/i.test(out)) {
    const prog = command.trim().split(/\s+/)[0];
    return `PowerShell can't find "${prog}". It may not be installed, or it isn't on your PATH.`;
  }
  return null;
}
const servers = new Map<string, Running>();

/** Which project's running dev server uses this port. */
export function previewPort(port: number): string | null {
  for (const [id, r] of servers) if (r.exit === null && r.url && Number(new URL(r.url).port) === port) return id;
  return null;
}

/** Adds the processes a run has started so far (its whole process tree) to what it tracks. */
async function trackRun(s: Studio, r: Running) {
  if (!r.proc.pid) return;
  await trackTree(r.proc.pid, r.pids);
  saveTracked(s);
}

function killRun(r: Running) {
  killPids([...(r.proc.pid ? [r.proc.pid] : []), ...r.pids.keys()]);
}

const trackedFile = (s: Studio) => path.join(s.dataDir, "previews.json");

/** Writes the processes of every running preview to disk, for the clean-up after a crash or restart. */
function saveTracked(s: Studio) {
  const list = [...servers.values()].filter((r) => r.exit === null).flatMap((r) => [...r.pids].map(([pid, created]) => ({ pid, created })));
  try {
    fs.writeFileSync(trackedFile(s), JSON.stringify(list));
  } catch {}
}

/**
 * Brimtail just started: preview servers from last time that are still running (because Brimtail closed
 * or crashed before it could stop them) are stopped, but only processes whose start time matches
 * what was recorded, so nothing else is ever touched. Returns how many it stopped.
 */
export async function cleanupLeftoverPreviews(s: Studio): Promise<number> {
  const n = await cleanupLeftovers(trackedFile(s));
  if (n) s.log(USER, null, "preview.cleanup", null, { stopped: n });
  return n;
}

/** Does anything answer at this address? (Any HTTP response counts; an empty reply or no connection doesn't.) */
function answers(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const get = url.startsWith("https:") ? https.get : http.get;
    // A dev server's own certificate is usually self-signed: any answer counts, so don't check it.
    const req = get(url, { timeout: 2500, ...(url.startsWith("https:") ? { rejectUnauthorized: false } : {}) }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

/** After the server prints its address: check the page really answers; if not, say why in plain words. */
async function checkAnswers(s: Studio, projectId: string, r: Running) {
  const url = r.url!;
  for (const wait of [300, 1500, 3000]) {
    await new Promise((res) => setTimeout(res, wait));
    if (r.exit !== null || servers.get(projectId) !== r) return;
    if (await answers(url)) return;
  }
  if (r.exit !== null || servers.get(projectId) !== r) return;
  const port = /:(\d{2,5})/.exec(url.replace(/^https?:\/\/\[[^\]]*\]/, "").replace(/^https?:\/\//, ""))?.[1];
  // Who else is on that port? (Not part of this run.)
  let who = "";
  if (port && process.platform === "win32") {
    const out = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue).OwningProcess`], { windowsHide: true, timeout: 8000 });
    const owners = String(out.stdout ?? "").split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number).filter((p) => !r.pids.has(p));
    if (owners.length) {
      const all = await listProcesses();
      const o = all.find((x) => x.pid === owners[0]);
      if (o) who = ` It looks like ${o.name} (process ${o.pid}, started ${new Date(o.created).toLocaleString()}) is also using port ${port}: probably a server left over from earlier. Close it, or use another port.`;
    }
  }
  r.problem = `The server started, but nothing answers at ${url}.${who || (port ? ` Another program may already be using port ${port} (for example a server left over from earlier). Close it, or use another port.` : "")}`;
  s.emit({ topic: "preview", project_id: projectId });
}

/** Starts the dev server (user only). One per project. */
export function startPreview(s: Studio, projectId: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can start the preview server");
  if (s.isHalted()) throw invalid("The emergency stop is on");
  const p = getProject(s, projectId);
  if (!p.root_path) throw invalid("This project has no folder. Link one in Projects first.");
  const cfg = getPreviewConfig(s, projectId);
  if (!cfg.command) throw invalid("Set the dev server command first (for example npm run dev)");
  const cur = servers.get(projectId);
  if (cur && cur.exit === null) throw invalid("The preview server is already running");
  closePage(s, projectId); // the dev server's page takes over
  const proc = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cfg.command], {
    cwd: p.root_path,
    windowsHide: true,
    // PYTHONUNBUFFERED: Python otherwise holds its output (and the address) back when it isn't in a window.
    env: { ...process.env, BROWSER: "none", PYTHONUNBUFFERED: "1", FORCE_COLOR: "0" },
  });
  const r: Running = { proc, command: cfg.command, url: null, log: [], started_at: new Date().toISOString(), exit: null, hint: null, stoppedByUser: false, urlFoundAt: null, pids: new Map(), problem: null };
  servers.set(projectId, r);
  const onData = (d: Buffer) => {
    const text = d.toString("utf8").replace(/\x1b\[[0-9;]*m/g, "");
    for (const line of text.split(/\r?\n/)) if (line.trim()) r.log.push(line);
    if (r.log.length > 400) r.log.splice(0, r.log.length - 400);
    if (!r.url) {
      const m = FOUND.exec(text);
      if (m) {
        // "All addresses" ([::] or 0.0.0.0) is opened as 127.0.0.1: the app's built-in browser can fail on
        // "localhost" here while 127.0.0.1 always reaches such a server. A printed localhost stays as is.
        r.url = m[1].replace("0.0.0.0", "127.0.0.1").replace(/\[::\]/, "127.0.0.1").replace(/[.,;:]+$/, "");
        r.urlFoundAt = new Date().toISOString();
        s.emit({ topic: "preview", project_id: projectId });
        void trackRun(s, r).then(() => checkAnswers(s, projectId, r));
      }
    }
    s.emit({ topic: "preview", project_id: projectId, data: { log: true } });
  };
  proc.stdout?.on("data", onData);
  proc.stderr?.on("data", onData);
  // Record the process tree as it grows (the server itself appears a moment after PowerShell).
  void trackRun(s, r);
  const tracker = setInterval(() => (r.exit === null ? void trackRun(s, r) : clearInterval(tracker)), 20_000);
  // PowerShell ended (crashed, or was killed on its own): end anything it started too. A server that
  // outlives it keeps its output pipes open, so "close" wouldn't come until the server ended, and the
  // server, unable to write its log, would sit on the port answering nothing. "exit" comes right away.
  proc.on("exit", () => {
    clearInterval(tracker);
    killPids([...r.pids.keys()].filter((x) => x !== proc.pid));
  });
  proc.on("close", (code) => {
    r.exit = code ?? 0;
    if (r.stoppedByUser) r.exit = 0;
    if (r.exit !== 0)
      try {
        r.hint = diagnose(p.root_path!, cfg.command, r.log) ?? "The server stopped with an error. Its output below says why.";
      } catch {}
    r.log.push(r.stoppedByUser ? "[you stopped the server]" : `[the server stopped${code ? ` with code ${code}` : ""}]`);
    saveTracked(s);
    s.emit({ topic: "preview", project_id: projectId });
  });
  proc.on("error", (e) => r.log.push(String(e)));
  s.log(a, projectId, "preview.start", null, { command: cfg.command });
  s.emit({ topic: "preview", project_id: projectId });
  return previewStatus(s, projectId);
}

export function stopPreview(s: Studio, projectId: string, a: Actx = USER) {
  const r = servers.get(projectId);
  if (r && r.exit === null) {
    r.stoppedByUser = true;
    killRun(r); // waits until every process of this server has ended
    s.log(a, projectId, "preview.stop", null, {});
  }
  return { ok: true };
}

/** Stops every preview server (emergency stop, shutdown). */
export function stopAllPreviews() {
  closeAllPages();
  let n = 0;
  for (const r of servers.values())
    if (r.exit === null) {
      r.stoppedByUser = true;
      killRun(r);
      n++;
    }
  return n;
}

export function previewStatus(s: Studio, projectId: string) {
  const cfg = getPreviewConfig(s, projectId);
  const r = servers.get(projectId);
  const running = !!r && r.exit === null;
  const page = pageStatus(projectId);
  return {
    config: cfg,
    /** A plain HTML file being shown (no dev server). */
    page,
    running,
    started_at: r?.started_at ?? null,
    exit: r?.exit ?? null,
    // The address to show: the one you set, else the one the server printed. While a new run is
    // starting there's none yet (so nothing loads before the server is up); after it stops the last
    // one is kept, so the page shows its last view greyed out instead of going blank.
    url: page?.url || cfg.url || r?.url || null,
    url_found_at: r?.urlFoundAt ?? null,
    detected_url: r?.url ?? null,
    hint: r?.hint ?? null,
    problem: running ? r?.problem ?? null : null,
    stopped_by_user: r?.stoppedByUser ?? false,
    log: r?.log.slice(-200) ?? [],
  };
}
