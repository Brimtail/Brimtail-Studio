// Agent runs with real processes: stopping a run ends the CLI and everything it started; anything a
// CLI leaves behind when it exits is ended; quitting Brimtail saves a checkpoint and stops every run; and
// the next start cleans up agent processes left over from a crash (and nothing else).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { updateProject } from "../src/domains/projects.js";
import { cleanupLeftoverAgents, cliRunner, ManagedCoordinator, updateManagedSettings, type RunOutcome, type RunSpec } from "../src/managed.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

const win = process.platform === "win32";
let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const created = (pid: number) =>
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToString('o')`], { windowsHide: true }).toString().trim();

/** A stand-in for an agent CLI: starts a long-lived child (like a shell or a server), writes its pid, then waits or exits. */
function fakeCli(dir: string, exitAfterMs: number | null) {
  const childFile = path.join(dir, "child.pid");
  const script = path.join(dir, "fake-cli.cjs");
  fs.writeFileSync(
    script,
    `const { spawn } = require("node:child_process");
     const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
     require("node:fs").writeFileSync(${JSON.stringify(childFile)}, String(c.pid));
     ${exitAfterMs === null ? "setInterval(() => {}, 1000);" : `setTimeout(() => process.exit(0), ${exitAfterMs});`}`,
  );
  const childPid = () => (fs.existsSync(childFile) ? Number(fs.readFileSync(childFile, "utf8")) : 0);
  return { cmd: { cmd: process.execPath, pre: [script] }, childPid };
}
function spec(dir: string, command: RunSpec["command"]): RunSpec {
  return { agent: "codex", cwd: dir, prompt: "hi", cliSession: null, tokenFile: path.join(env.s.dataDir, "x.token"), dataDir: env.s.dataDir, permission: "safe", timeoutMs: 0, command };
}
const recorded = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(env.s.dataDir, "agent-processes.json"), "utf8")) as { pid: number }[];
  } catch {
    return [];
  }
};

describe.runIf(win)("agent processes", () => {
  it("stopping a run ends the CLI and everything it started", async () => {
    const dir = fs.mkdtempSync(path.join(env.dir, "run-"));
    const fake = fakeCli(dir, null);
    let stop!: () => void;
    const outcome = cliRunner(spec(dir, fake.cmd), (s) => (stop = s));
    expect(await until(() => fake.childPid() > 0 && recorded().length >= 2)).toBe(true); // the CLI and its child are recorded
    const child = fake.childPid();
    expect(alive(child)).toBe(true);
    stop();
    expect(alive(child)).toBe(false); // gone straight away: stopping waits for it
    expect((await outcome).stopped).toBe(true);
    expect(recorded()).toEqual([]);
  }, 60_000);

  it("anything the CLI leaves behind when it exits is ended", async () => {
    const dir = fs.mkdtempSync(path.join(env.dir, "run-"));
    const fake = fakeCli(dir, 3000); // exits by itself after 3 s, leaving its child running
    const outcome = cliRunner(spec(dir, fake.cmd), () => {});
    expect(await until(() => fake.childPid() > 0)).toBe(true);
    const child = fake.childPid();
    await outcome;
    expect(await until(() => !alive(child))).toBe(true);
  }, 60_000);

  it("quitting Brimtail saves a checkpoint of where the agent was and stops its run", async () => {
    const seed = seedTwoProjects(env.s);
    const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
    updateProject(env.s, seed.A.id, { root_path: folder });
    updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true } });
    let stopped = false;
    const c = new ManagedCoordinator(
      env.s,
      (_spec, onStart) =>
        new Promise<RunOutcome>((resolve) =>
          onStart(() => {
            stopped = true;
            resolve({ ok: false, cliSession: null, result: null, error: null, limitHit: false, timedOut: false, stopped: true, output: "", tokensIn: null, tokensOut: null });
          }),
        ),
      { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null },
    );
    c.wake(seed.A.id, "codex", "work");
    expect(await until(() => c.state(seed.A.id).agents.codex.running)).toBe(true);
    expect(c.shutdown()).toBe(1);
    expect(stopped).toBe(true);
    const cp = env.s.db.get<any>("SELECT agent, summary FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC LIMIT 1", seed.A.id);
    expect(cp.summary).toMatch(/^Brimtail was closed \(saved by Brimtail\)\. Codex was in the middle of a run and was stopped because Brimtail was closed\./);
    expect(env.s.db.get<any>("SELECT status, error FROM managed_runs WHERE project_id = ?", seed.A.id)).toMatchObject({ status: "stopped", error: "Brimtail was closed during this run" });
    expect(c.wake(seed.A.id, "codex", "after").action).toBe("skipped"); // nothing starts after quitting
  }, 30_000);

  it("the next start stops agent processes left over from a crash, and only those", async () => {
    const dir = fs.mkdtempSync(path.join(env.dir, "left-"));
    const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, stdio: "ignore", detached: true, windowsHide: true });
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, stdio: "ignore", detached: true, windowsHide: true });
    try {
      await sleep(500);
      fs.writeFileSync(
        path.join(env.s.dataDir, "agent-processes.json"),
        JSON.stringify([
          { pid: left.pid, created: created(left.pid!) },
          { pid: other.pid, created: "2000-01-01T00:00:00.0000000+00:00" }, // the number now belongs to something else: leave it
        ]),
      );
      expect(await cleanupLeftoverAgents(env.s)).toBe(1);
      expect(await until(() => !alive(left.pid!))).toBe(true);
      expect(alive(other.pid!)).toBe(true);
      expect(recorded()).toEqual([]);
    } finally {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(left.pid), "/PID", String(other.pid)], { windowsHide: true, stdio: "ignore" });
      } catch {}
    }
  }, 30_000);
});
