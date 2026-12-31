// Web Preview with a real Python server: Stop really ends it, a server that outlives its PowerShell is
// ended too, and a restart cleans up servers left over from last time (and nothing else).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { updateProject } from "../src/domains/projects.js";
import * as preview from "../src/domains/preview.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

const win = process.platform === "win32";
let env: ReturnType<typeof makeStudio>;

// Every server this file starts ends by itself once the flag file is gone, so none is left behind
// even when a test fails and Windows refuses to end it from outside (taskkill, process listing).
let flag = "";
let serve = "";
let ports: number[] = [];
beforeEach(() => {
  env = makeStudio();
  ports = [];
  flag = path.join(env.dir, "serving");
  serve = path.join(env.dir, "serve.py");
  fs.writeFileSync(flag, "");
  fs.writeFileSync(
    serve,
    [
      "import os, runpy, sys, threading, time",
      "flag = sys.argv.pop(1)",
      "def watch():",
      "    while os.path.exists(flag): time.sleep(0.1)",
      "    os._exit(0)",
      "threading.Thread(target=watch, daemon=True).start()",
      'runpy.run_module("http.server", run_name="__main__", alter_sys=True)',
    ].join("\n"),
  );
});
afterEach(async () => {
  preview.stopAllPreviews();
  fs.rmSync(flag, { force: true });
  for (const port of ports) await until(async () => !(await answers(local(port))));
  await sleep(500); // a process that just ended can still hold its folder for a moment
  env.cleanup();
});
/** A preview command for a real Python server. */
const server = (port: number) => `python '${serve}' '${flag}' ${port}`;

/** A port nothing is listening on right now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, () => {
      const { port } = s.address() as net.AddressInfo;
      ports.push(port);
      s.close(() => resolve(port));
    });
  });
const local = (port: number) => `http://127.0.0.1:${port}/`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function answers(url: string) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}
async function until(fn: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
}
function site() {
  const seed = seedTwoProjects(env.s);
  const folder = fs.mkdtempSync(path.join(env.dir, "site-"));
  fs.writeFileSync(path.join(folder, "index.html"), "<h1>hi</h1>");
  updateProject(env.s, seed.A.id, { root_path: folder });
  return { ...seed, folder };
}
const tracked = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(env.s.dataDir, "previews.json"), "utf8")) as { pid: number; created: string }[];
  } catch {
    return [];
  }
};
const created = (pid: number) =>
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToString('o')`], { windowsHide: true }).toString().trim();

describe.runIf(win)("Web Preview processes", () => {
  it("Stop ends the real server, so nothing answers on its port afterwards", async () => {
    const { A } = site();
    const port = await freePort();
    preview.updatePreviewConfig(env.s, A.id, { command: server(port) });
    preview.startPreview(env.s, A.id);
    expect(await until(() => !!preview.previewStatus(env.s, A.id).url_found_at)).toBe(true);
    expect(preview.previewStatus(env.s, A.id).url).toBe(local(port));
    expect(await until(() => answers(local(port)))).toBe(true);
    expect(await until(() => tracked().length >= 2)).toBe(true); // PowerShell and Python are both tracked
    preview.stopPreview(env.s, A.id);
    expect(await answers(local(port))).toBe(false); // gone straight away: Stop waits for it
    expect(await until(() => !preview.previewStatus(env.s, A.id).running)).toBe(true);
    expect(tracked()).toEqual([]);
  }, 60_000);

  it("a server that outlives its PowerShell is ended too", async () => {
    const { A } = site();
    const port = await freePort();
    preview.updatePreviewConfig(env.s, A.id, { command: server(port) });
    preview.startPreview(env.s, A.id);
    expect(await until(() => answers(local(port)))).toBe(true);
    expect(await until(() => tracked().length >= 2)).toBe(true);
    // Only PowerShell dies here, and Python keeps the port.
    const ps = tracked()[0].pid;
    execFileSync("taskkill", ["/PID", String(ps), "/F"], { windowsHide: true });
    expect(await until(async () => !(await answers(local(port))))).toBe(true);
  }, 60_000);

  it("a restart stops servers left over from last time, and only those", async () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "left-"));
    const [leftPort, otherPort] = [await freePort(), await freePort()];
    const left = spawn("python", [serve, flag, String(leftPort)], { cwd: folder, windowsHide: true, stdio: "ignore", detached: true });
    const other = spawn("python", [serve, flag, String(otherPort)], { cwd: folder, windowsHide: true, stdio: "ignore", detached: true });
    try {
      expect(await until(() => answers(local(leftPort)))).toBe(true);
      expect(await until(() => answers(local(otherPort)))).toBe(true);
      fs.writeFileSync(
        path.join(env.s.dataDir, "previews.json"),
        JSON.stringify([
          { pid: left.pid, created: created(left.pid!) },
          { pid: other.pid, created: "2000-01-01T00:00:00.0000000+00:00" }, // the number was reused by something else: leave it
        ]),
      );
      expect(await preview.cleanupLeftoverPreviews(env.s)).toBe(1);
      expect(await until(async () => !(await answers(local(leftPort))))).toBe(true);
      expect(await answers(local(otherPort))).toBe(true); // untouched
      expect(tracked()).toEqual([]);
    } finally {
      left.kill();
      other.kill();
    }
  }, 60_000);

  it("says so when the page doesn't answer", async () => {
    const { A } = site();
    // Prints an address but serves nothing there.
    const port = await freePort();
    preview.updatePreviewConfig(env.s, A.id, { command: `Write-Output 'Serving HTTP on :: port ${port} (http://[::]:${port}/) ...'; while (Test-Path '${flag}') { Start-Sleep -Milliseconds 200 }` });
    preview.startPreview(env.s, A.id);
    expect(await until(() => !!preview.previewStatus(env.s, A.id).problem, 20_000)).toBe(true);
    expect(preview.previewStatus(env.s, A.id).problem).toContain(`nothing answers at ${local(port)}`);
    preview.stopPreview(env.s, A.id);
  }, 60_000);
});
