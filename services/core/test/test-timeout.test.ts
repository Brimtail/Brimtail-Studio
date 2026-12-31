// A test command that runs too long is stopped together with everything it started.
import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { powershellRunner } from "../src/domains/health.js";

// Lets a test make the tree kill do nothing, as when taskkill is refused.
const treeKill = vi.hoisted(() => ({ broken: false }));
vi.mock("../src/procs.js", async (original) => {
  const real = await original<typeof import("../src/procs.js")>();
  return { ...real, killPids: (pids: number[]) => (treeKill.broken ? undefined : real.killPids(pids)) };
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it.runIf(process.platform === "win32")("a timed-out test command leaves no child process running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-timeout-"));
  fs.writeFileSync(path.join(dir, "child.cjs"), 'require("fs").writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);');
  let pid = 0;
  try {
    const r = await powershellRunner("node child.cjs", dir, 8_000);
    pid = Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8"));
    expect(r.output).toContain("stopped after");
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
  } finally {
    if (pid && alive(pid)) process.kill(pid);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}, 60_000);

it.runIf(process.platform === "win32")("also ends a process whose launcher had already exited", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-timeout-"));
  fs.writeFileSync(path.join(dir, "child.cjs"), 'require("fs").writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);');
  fs.writeFileSync(path.join(dir, "launch.cjs"), 'require("child_process").spawn(process.execPath, ["child.cjs"], { detached: true, stdio: "ignore" }).unref();');
  let pid = 0;
  try {
    const r = await powershellRunner("node launch.cjs; Start-Sleep -Seconds 40", dir, 8_000);
    pid = Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8"));
    expect(r.output).toContain("stopped after");
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((res) => setTimeout(res, 100));
    expect(alive(pid)).toBe(false);
  } finally {
    if (pid && alive(pid)) process.kill(pid);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}, 60_000);

it.runIf(process.platform === "win32")("still stops on time when the tree kill fails", async () => {
  treeKill.broken = true;
  try {
    const started = Date.now();
    const r = await powershellRunner("Start-Sleep -Seconds 40", os.tmpdir(), 8_000);
    expect(r.output).toContain("stopped after");
    expect(Date.now() - started).toBeLessThan(25_000);
  } finally {
    treeKill.broken = false;
  }
}, 60_000);

it.runIf(process.platform === "win32")("keeps a finished command's output and exit code", async () => {
  const ok = await powershellRunner(`node -e "console.log('fine')"`, os.tmpdir(), 30_000);
  expect([ok.code, ok.output.trim()]).toEqual([0, "fine"]);
  expect((await powershellRunner("exit 3", os.tmpdir(), 30_000)).code).toBe(3);
}, 60_000);
