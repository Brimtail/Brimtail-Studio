// The agents' command-line tools: what's installed, and installing, updating or removing them.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AGENT_IDS, type AdapterInfo, type AgentId } from "@brimtail/shared-types";
import { now } from "../db.js";
import { invalid } from "../errors.js";
import { npmGlobalRoot, resolveCli } from "../managed.js";
import { USER, type Actx, type Studio } from "../studio.js";

// ---------------- helpers ----------------

export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 10_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err: any, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || err?.message || "") });
    });
  });
}

export async function which(cmd: string): Promise<string | null> {
  const r = await run(process.platform === "win32" ? "where.exe" : "which", [cmd], { timeoutMs: 5000 });
  if (r.code !== 0) return null;
  const hits = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (process.platform !== "win32") return hits[0] ?? null;
  // npm puts several launchers side by side (claude, claude.cmd, claude.ps1); only .exe/.cmd run from Windows.
  return hits.find((h) => /\.(exe|cmd|bat)$/i.test(h)) ?? null;
}

/** Runs a Windows .cmd/.bat launcher (needs a shell). Arguments here are fixed, never user text. */
function runLauncher(file: string, args: string[], timeoutMs: number) {
  return new Promise<{ code: number; stdout: string }>((resolve) => {
    const p = spawn([`"${file}"`, ...args].join(" "), { shell: true, windowsHide: true });
    let out = "";
    p.stdout?.on("data", (d) => (out += d));
    p.stderr?.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, stdout: out });
    });
    p.on("error", () => resolve({ code: 1, stdout: out }));
  });
}

// ---------------- agent adapters ----------------

/** Detect the installed agent CLI. Managed runs are started separately in managed.ts. */
export interface AgentAdapter {
  id: AgentId;
  name: string;
  command: string;
  detect(): Promise<AdapterInfo>;
}

function makeAdapter(id: AgentId, name: string, command: string): AgentAdapter {
  return {
    id,
    name,
    command,
    async detect() {
      const p = await which(command);
      let version: string | null = null;
      if (p) {
        const r = /\.(cmd|bat)$/i.test(p) ? await runLauncher(p, ["--version"], 20_000) : await run(p, ["--version"], { timeoutMs: 20_000 });
        version = r.code === 0 ? r.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? null : null;
      }
      return {
        id,
        name,
        installed: !!p,
        version,
        path: p,
        verified_capabilities: [],
        notes: p
          ? "Installed and ready for managed mode (switch it on per project in the Managed mode panel below)."
          : `The ${command} command-line tool is not installed. Attached mode (MCP) still works from the ${name} app once connected.`,
      };
    },
  };
}

export const ADAPTERS: Record<AgentId, AgentAdapter> = {
  codex: makeAdapter("codex", "Codex", "codex"),
  claude: makeAdapter("claude", "Claude Code", "claude"),
};

export async function detectAdapters(): Promise<AdapterInfo[]> {
  return Promise.all(Object.values(ADAPTERS).map((a) => a.detect()));
}

// ---------------- installing / uninstalling the command-line tools ----------------

/** The official npm packages. Fixed here: the user only ever picks "claude" or "codex". */
export const CLI_PACKAGES: Record<AgentId, string> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
};

export interface CliJob {
  agent: AgentId;
  action: "install" | "uninstall" | "update";
  package: string;
  started_at: string;
  finished_at: string | null;
  done: boolean;
  ok: boolean | null;
  lines: string[];
}

/**
 * The tools Brimtail installed itself get a note in the data folder, and the uninstaller removes only
 * those. One that was on this PC before never gets a note.
 */
const addedNote = (s: Studio, agent: AgentId) => path.join(s.dataDir, "added-tools", agent);
const npmFolder = (agent: AgentId) => path.join(npmGlobalRoot(), ...CLI_PACKAGES[agent].split("/"));
function noteAdded(s: Studio, agent: AgentId, added: boolean) {
  try {
    if (!added) return fs.rmSync(addedNote(s, agent), { force: true });
    fs.mkdirSync(path.dirname(addedNote(s, agent)), { recursive: true });
    fs.writeFileSync(addedNote(s, agent), "Brimtail installed this tool, so uninstalling Brimtail removes it too.\n");
  } catch (e) {
    console.error("[core] added-tools note:", e);
  }
}
/** You removed one yourself: if you install it again on your own, it's yours. */
export function forgetRemovedTools(s: Studio) {
  for (const agent of AGENT_IDS) if (!fs.existsSync(npmFolder(agent))) noteAdded(s, agent, false);
}

let cliJob: CliJob | null = null;
/** Its program files are being replaced right now, so it can't be started. */
export const cliBusy = (agent: AgentId) => !!cliJob && !cliJob.done && cliJob.agent === agent;
export const getCliJob = () => cliJob;

/**
 * Runs `npm install -g <pkg>@latest` or `npm uninstall -g <pkg>` for one agent, streaming output
 * to the UI. Only the CLI package is touched: the shared settings folders (~/.claude, ~/.codex)
 * are never deleted, because the desktop apps use them too (chats, sign-in).
 */
export function startCliJob(s: Studio, agent: AgentId, action: "install" | "uninstall" | "update", a: Actx = USER): CliJob {
  if (a.actor !== "user") throw invalid("Only the user can install or uninstall tools");
  const pkg = CLI_PACKAGES[agent];
  if (!pkg) throw invalid("Unknown agent");
  if (action !== "install" && action !== "uninstall" && action !== "update") throw invalid("Unknown action");
  if (cliJob && !cliJob.done) throw invalid(`Already busy with ${cliJob.package}. Wait for it to finish.`);
  // Its own installer (or the store) keeps it somewhere npm doesn't look.
  if (action !== "install" && !fs.existsSync(npmFolder(agent)) && resolveCli(agent))
    throw invalid(`${agent === "claude" ? "Claude Code" : "Codex"} wasn't installed with npm, so Brimtail can't ${action} it. ${action === "update" ? `Update it in a terminal: ${agent} update` : "Uninstall it the way you installed it"}.`);
  const args = action !== "uninstall" ? ["install", "-g", `${pkg}@latest`] : ["uninstall", "-g", pkg];
  const before = fs.existsSync(npmFolder(agent));
  const job: CliJob = { agent, action, package: pkg, started_at: now(), finished_at: null, done: false, ok: null, lines: [`> npm ${args.join(" ")}`] };
  cliJob = job;
  const emit = () => s.emit({ topic: "integrations", project_id: null, data: { cli_job: job } });
  let pending: ReturnType<typeof setTimeout> | null = null;
  const push = (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) job.lines.push(line.slice(0, 500));
    if (job.lines.length > 400) job.lines.splice(1, job.lines.length - 400);
    pending ??= setTimeout(() => {
      pending = null;
      emit();
    }, 250);
  };
  // Fixed command + fixed arguments (no user text), so running through the shell is safe; npm is npm.cmd on Windows.
  const proc = spawn(["npm", ...args].join(" "), { shell: true, windowsHide: true });
  proc.stdout?.on("data", push);
  proc.stderr?.on("data", push);
  const timer = setTimeout(() => {
    job.lines.push("Stopped: took longer than 10 minutes.");
    proc.kill();
  }, 10 * 60_000);
  const finish = (code: number | null) => {
    clearTimeout(timer);
    if (job.done) return;
    job.done = true;
    job.ok = code === 0;
    job.finished_at = now();
    if (action === "install" && job.ok && !before && fs.existsSync(npmFolder(agent))) noteAdded(s, agent, true);
    if (!fs.existsSync(npmFolder(agent))) noteAdded(s, agent, false);
    job.lines.push(job.ok ? `Done: ${action === "install" ? "installed" : action === "update" ? "updated" : "uninstalled"} ${pkg}.` : `Failed (exit code ${code}).`);
    if (!job.ok && /EBUSY|EPERM|resource busy|operation not permitted/i.test(job.lines.join("\n")))
      job.lines.push(`A file was in use: close every open ${agent === "claude" ? "Claude Code" : "Codex"} window (also in terminals and VS Code), then try again.`);
    void import("./cliUpdates.js").then((m) => m.checkCliUpdates(s)).catch(() => {});
    s.log(a, null, `cli.${action}`, { type: "package", id: pkg }, { ok: job.ok });
    emit();
  };
  proc.on("close", finish);
  proc.on("error", (e) => {
    job.lines.push(`Could not start npm: ${e.message}`);
    finish(1);
  });
  s.log(a, null, `cli.${action}.start`, { type: "package", id: pkg });
  emit();
  return job;
}
