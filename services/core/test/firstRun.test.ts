// Release 1.0.0: safe updates, the search AI added later, the sign-in check, and what programs inherit.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { backupBeforeUpgrade } from "../src/backup.js";
import { Db, StartError } from "../src/db.js";
import { forgetRemovedTools, getCliJob, startCliJob } from "../src/domains/integrations.js";
import { createProject } from "../src/domains/projects.js";
import { getSignIn, openSignIn, signedIn, stopSignIn } from "../src/domains/signIn.js";
import { mcpConfigSnippets } from "../src/mcpConfig.js";
import { resolveCli } from "../src/managed.js";
import { MODEL_FILES, installSearchAi, searchAi, type ModelFile } from "../src/searchAi.js";
import { Studio } from "../src/studio.js";
import { addToolFolders, nodeCommand } from "../src/tools.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const saved = { ...process.env };
beforeEach(() => void (env = makeStudio()));
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  env.cleanup();
});

const file = () => path.join(env.dir, "copy.sqlite");
/** A database as an older version left it: its last upgrade hasn't happened yet. */
function olderData() {
  env.s.db.run(`VACUUM INTO '${file().replace(/'/g, "''")}'`);
  const raw = new DatabaseSync(file());
  raw.exec("DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)");
  raw.close();
}

it("an update stops when its backup fails, and changes nothing", () => {
  olderData();
  const before = fs.readFileSync(file());
  expect(() => new Db(file(), { beforeMigrate: () => { throw new Error("disk is full"); } })).toThrow(StartError);
  expect(() => new Db(file(), { beforeMigrate: () => { throw new Error("disk is full"); } })).toThrow(/Nothing was changed.*disk is full/);
  const raw = new DatabaseSync(file());
  expect((raw.prepare("SELECT COUNT(*) n FROM schema_migrations").get() as any).n).toBe((env.s.db.get<any>("SELECT COUNT(*) n FROM schema_migrations").n as number) - 1);
  raw.close();
  expect(before.length).toBeGreaterThan(0);
});

it("a backup that breaks off leaves no half file behind", () => {
  const half = { exec: (sql: string) => { fs.writeFileSync(/'(.+)'/.exec(sql)![1]!, "half"); throw new Error("disk is full"); } };
  expect(() => backupBeforeUpgrade(env.dir, half)).toThrow(/disk is full/);
  expect(fs.readdirSync(path.join(env.dir, "backups"))).toEqual([]);
});

it("an older Brimtail won't open data a newer one saved", () => {
  env.s.db.run(`VACUUM INTO '${file().replace(/'/g, "''")}'`);
  const raw = new DatabaseSync(file());
  raw.exec("INSERT INTO schema_migrations VALUES (99999, 'from the future', '2030-01-01')");
  raw.close();
  expect(() => new Db(file())).toThrow(/saved by a newer version/);
  const again = new DatabaseSync(file());
  expect((again.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE version = 99999").get() as any).n).toBe(1);
  again.close();
});

const text = "a small stand-in for the model";
const small = (name: string): ModelFile => ({ from: name, name, size: text.length, sha256: crypto.createHash("sha256").update(text).digest("hex") });
const files = MODEL_FILES.map((f) => small(f.name));

it("the search AI can be added later, and only the exact files are used", async () => {
  delete process.env.BRIMTAIL_BUNDLED_MODELS;
  delete process.env.BRIMTAIL_MODELS_DIR;
  const home = path.join(env.dir, "models");
  expect(searchAi(env.s)).toMatchObject({ available: false, progress: null, error: null });
  const wrong = await installSearchAi(env.s, undefined, async () => new Response("b" + text.slice(1)), files);
  expect(wrong.available).toBe(false);
  expect(wrong.error).toMatch(/isn't the file Brimtail expects/);
  expect((await installSearchAi(env.s, undefined, async () => new Response(text + "more"), files)).available).toBe(false);
  expect((await installSearchAi(env.s, undefined, async () => { throw new Error("offline"); }, files)).error).toMatch(/couldn't be reached/);
  expect(fs.readdirSync(home)).toEqual([]);
  expect(await installSearchAi(env.s, undefined, async () => new Response(text), files)).toMatchObject({ available: true, progress: null, error: null });
  await expect(installSearchAi(env.s, { actor: "claude", sessionId: null } as any)).rejects.toThrow(/Only the user/);
});

it("the sign-in check keeps only yes, no or unknown", () => {
  const r = (stdout: string, stderr = "", code = 0) => ({ stdout, stderr, code });
  expect(signedIn("claude", r('{"loggedIn":true,"email":"someone"}'))).toBe(true);
  expect(signedIn("claude", r('{"loggedIn":false}', "", 1))).toBe(false);
  expect(signedIn("claude", r("unknown command", "", 1))).toBeNull();
  expect(signedIn("codex", r("", "Logged in using ChatGPT"))).toBe(true);
  expect(signedIn("codex", r("", "Not logged in", 1))).toBe(false);
  expect(signedIn("codex", r("", "error", 2))).toBeNull();
});

it("with Brimtail's own Node.js, chats are told exactly where it is", () => {
  delete process.env.BRIMTAIL_OWN_NODE;
  expect(nodeCommand()).toBe("node");
  expect(mcpConfigSnippets(env.s, "claude", "t").command).toContain("-- node ");
  process.env.BRIMTAIL_OWN_NODE = "1";
  expect(mcpConfigSnippets(env.s, "claude", "t").command).toContain(`-- "${process.execPath}" `);
  expect(JSON.parse(mcpConfigSnippets(env.s, "claude", "t").json!).mcpServers["brimtail-studio"].command).toBe(process.execPath);
  expect(mcpConfigSnippets(env.s, "codex", "t").toml).toContain(JSON.stringify(process.execPath));
});

it("finds Claude Code from its own installer too, and adds the tool folders last", () => {
  const home = path.join(env.dir, "home");
  const exe = path.join(home, ".local", "bin", "claude.exe");
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, "");
  Object.assign(process.env, { APPDATA: path.join(home, "roaming"), USERPROFILE: home, PATH: "C:\\Mine" });
  expect(resolveCli("claude")).toEqual({ cmd: exe, pre: [] });
  expect(resolveCli("codex")).toBeNull();
  addToolFolders();
  expect(process.env.PATH!.split(path.delimiter)).toEqual(["C:\\Mine", path.join(home, "roaming", "npm"), path.join(home, ".local", "bin")]);
});

/** A PC with its own npm folder, and an npm that only makes or removes the tool's folder. */
function fakePc() {
  const home = fs.mkdtempSync(path.join(env.dir, "pc-"));
  const pkg = path.join(home, "roaming", "npm", "node_modules", "@openai", "codex");
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm.cmd"), `@if "%1"=="install" (mkdir "${pkg}" 2>nul & exit /b 0) else (rmdir /s /q "${pkg}" & exit /b 0)\r\n`);
  Object.assign(process.env, { APPDATA: path.join(home, "roaming"), USERPROFILE: home, PATH: `${bin};${process.env.SystemRoot}\\System32` });
  return { pkg, note: path.join(env.s.dataDir, "added-tools", "codex") };
}
const jobEnds = async () => {
  for (let i = 0; i < 200 && !getCliJob()?.done; i++) await new Promise((r) => setTimeout(r, 50));
  expect(getCliJob()).toMatchObject({ done: true, ok: true });
};

it("remembers which tools Brimtail installed itself, and never claims one that was there before", async () => {
  const { pkg, note } = fakePc();
  startCliJob(env.s, "codex", "install");
  await jobEnds();
  expect(fs.existsSync(note)).toBe(true);
  startCliJob(env.s, "codex", "update");
  await jobEnds();
  expect(fs.existsSync(note)).toBe(true);
  startCliJob(env.s, "codex", "uninstall");
  await jobEnds();
  expect(fs.existsSync(note)).toBe(false);
  // It's there already: yours, also when Brimtail puts it in place again.
  fs.mkdirSync(pkg, { recursive: true });
  startCliJob(env.s, "codex", "install");
  await jobEnds();
  expect(fs.existsSync(note)).toBe(false);
  // Brimtail installed it, you removed it yourself: the note goes.
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, "");
  forgetRemovedTools(env.s);
  expect(fs.existsSync(note)).toBe(true);
  fs.rmSync(pkg, { recursive: true });
  forgetRemovedTools(env.s);
  expect(fs.existsSync(note)).toBe(false);
}, 30_000);

it("signing in runs without a window, and only says how it ended", () => {
  const { pkg } = fakePc();
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "bin", "codex.js"), "");
  const runs: { args: string[]; opts: any; proc: any }[] = [];
  const start = ((_cmd: string, args: string[], opts: any) => {
    const proc: any = new EventEmitter();
    proc.unref = () => {};
    proc.exitCode = null;
    runs.push({ args, opts, proc });
    return proc;
  }) as any;
  expect(() => openSignIn(env.s, "codex", false, { actor: "claude", sessionId: null } as any, start)).toThrow(/Only the user/);
  openSignIn(env.s, "codex", false, undefined, start);
  expect(runs[0]!.args.at(-1)).toBe("login");
  expect(runs[0]!.opts).toMatchObject({ windowsHide: true, stdio: "ignore" });
  expect(getSignIn()).toEqual({ agent: "codex", status: "waiting" });
  runs[0]!.proc.emit("exit", 1);
  expect(getSignIn()).toEqual({ agent: "codex", status: "failed" });
  openSignIn(env.s, "codex", false, undefined, start);
  openSignIn(env.s, "codex", false, undefined, start);
  runs[1]!.proc.emit("exit", 1); // the first try, replaced by the second
  expect(getSignIn()!.status).toBe("waiting");
  runs[2]!.proc.emit("exit", 0);
  expect(getSignIn()!.status).toBe("done");
  openSignIn(env.s, "codex", false, undefined, start);
  stopSignIn();
  expect(getSignIn()).toBeNull();
});

it("programs Brimtail starts never get its private key", async () => {
  const main = path.resolve("services/core/src/main.ts");
  const probe = path.join(env.dir, "probe.mjs");
  // Runs the real start-up, then looks at what a new program would be given.
  fs.writeFileSync(probe, `await import(${JSON.stringify("file:///" + main.replace(/\\/g, "/"))}); setTimeout(() => { console.log("KEY=" + (process.env.BRIMTAIL_ADMIN_SECRET ?? "none")); process.exit(0); }, 3000);`);
  const out = await new Promise<string>((done) => {
    const p = spawn(process.execPath, ["--import", "tsx", probe], { env: { ...process.env, BRIMTAIL_ADMIN_SECRET: "test-admin-secret-0123456789", BRIMTAIL_DATA_DIR: path.join(env.dir, "data"), BRIMTAIL_PORT: "0" } });
    let o = "";
    p.stdout.on("data", (d) => (o += d));
    p.on("close", () => done(o));
  });
  expect(out).toContain("BRIMTAIL_READY");
  expect(out).toContain("KEY=none");
}, 30_000);

it("only a new Brimtail starts with the setup; whoever has projects already doesn't get it", () => {
  expect(env.s.getSettings().first_run).toEqual({ setup: false, tour: false });
  env.s.db.run("DELETE FROM settings WHERE key = 'first_run'");
  createProject(env.s, { name: "Older project" });
  const again = new Studio(env.s.db, env.dir);
  expect(again.getSettings().first_run).toEqual({ setup: true, tour: true });
});

it("a tool that wasn't installed with npm isn't updated or removed with npm", () => {
  const home = fs.mkdtempSync(path.join(env.dir, "home-"));
  process.env.APPDATA = path.join(home, "roaming");
  process.env.USERPROFILE = home;
  process.env.PATH = home;
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local", "bin", "claude.exe"), "");
  expect(() => startCliJob(env.s, "claude", "update")).toThrow(/wasn't installed with npm.*claude update/);
  expect(() => startCliJob(env.s, "claude", "uninstall")).toThrow(/wasn't installed with npm/);
});
