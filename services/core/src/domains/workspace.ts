// File explorer and terminal. Everything is confined to the project's root folder.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { invalid, notFound } from "../errors.js";
import { newId } from "../db.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";

const HIDDEN = new Set(["node_modules", ".git", "target", "dist", ".venv", "__pycache__"]);

function projectRoot(s: Studio, projectId: string): string {
  const p = getProject(s, projectId);
  if (!p.root_path) throw invalid("This project has no folder. Set one in Projects first.");
  return p.root_path;
}

/** Resolves a relative path and refuses anything outside the project root (including via symlinks). */
export function safeResolve(root: string, rel: string): string {
  const abs = path.resolve(root, rel || ".");
  const relToRoot = path.relative(root, abs);
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) throw invalid("Path is outside the project folder");
  if (fs.existsSync(abs)) {
    const real = fs.realpathSync(abs);
    const realRoot = fs.realpathSync(root);
    const r2 = path.relative(realRoot, real);
    if (r2.startsWith("..") || path.isAbsolute(r2)) throw invalid("Path is outside the project folder");
  }
  return abs;
}

export function listDir(s: Studio, projectId: string, rel = "") {
  const root = projectRoot(s, projectId);
  const dir = safeResolve(root, rel);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw notFound("Folder");
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((e) => !e.name.startsWith(".") || e.name === ".gitignore")
    .map((e) => {
      const full = path.join(dir, e.name);
      let size = 0;
      let mtime = "";
      try {
        const st = fs.statSync(full);
        size = st.size;
        mtime = st.mtime.toISOString();
      } catch {}
      return { name: e.name, path: path.relative(root, full).replace(/\\/g, "/"), dir: e.isDirectory(), size, mtime, hidden: HIDDEN.has(e.name) };
    })
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

export function readFile(s: Studio, projectId: string, rel: string) {
  const root = projectRoot(s, projectId);
  const file = safeResolve(root, rel);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw notFound("File");
  const st = fs.statSync(file);
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(Math.min(st.size, 512 * 1024));
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  const binary = buf.subarray(0, 8000).includes(0);
  return { path: rel, size: st.size, binary, truncated: st.size > buf.length, content: binary ? "" : buf.toString("utf8") };
}

// ---------------- terminal ----------------

interface TermProc {
  id: string;
  projectId: string;
  command: string;
  proc: ChildProcess;
  startedAt: string;
  /** You pressed Stop, or the time limit ended it. */
  stopped?: "user" | "time";
}
const terminals = new Map<string, TermProc>();

/** Runs a command YOU typed in the UI, inside the project folder, with a time limit. */
export function terminalRun(s: Studio, projectId: string, command: string, a: Actx = USER) {
  if (a.actor !== "user") throw invalid("Only the user can run terminal commands");
  const root = projectRoot(s, projectId);
  if (!command.trim()) throw invalid("Command is required");
  const id = newId("trm");
  const proc = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`], { cwd: root, windowsHide: true });
  const limitMs = s.getSettings().agent_time_limit_minutes * 60_000;
  const term: TermProc = { id, projectId, command, proc, startedAt: new Date().toISOString() };
  terminals.set(id, term);
  const timer = setTimeout(() => ((term.stopped = "time"), stopTree(proc)), limitMs);
  const out = (stream: "stdout" | "stderr") => {
    const text = new StringDecoder("utf8"); // a letter can arrive in two pieces
    return (d: Buffer) => s.emit({ topic: "terminal", project_id: projectId, data: { id, stream, text: text.write(d) } });
  };
  proc.stdout?.on("data", out("stdout"));
  proc.stderr?.on("data", out("stderr"));
  proc.on("close", (code) => {
    clearTimeout(timer);
    terminals.delete(id);
    s.emit({ topic: "terminal", project_id: projectId, data: { id, exit: code, stopped: term.stopped } });
  });
  s.log(a, projectId, "terminal.run", { type: "terminal", id }, { command });
  return { id };
}

export function terminalKill(id: string) {
  const t = terminals.get(id);
  if (!t) return;
  t.stopped = "user";
  stopTree(t.proc);
}

/** The command still running for this project, so the page can show it again after you looked elsewhere. */
export const terminalRunning = (projectId: string) => [...terminals.values()].find((t) => t.projectId === projectId)?.id ?? null;

/** Stops the command and everything it started (a dev server would otherwise keep running). */
function stopTree(proc: ChildProcess) {
  if (process.platform !== "win32" || !proc.pid) return void proc.kill();
  spawn("taskkill.exe", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => proc.kill());
}

export function killAllProcesses(): number {
  const n = terminals.size;
  for (const t of terminals.values()) {
    t.stopped = "user";
    stopTree(t.proc);
  }
  return n;
}
