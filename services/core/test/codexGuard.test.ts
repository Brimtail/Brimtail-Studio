// Codex's half of the folder lock: the same guard, run the way Codex runs it, and trusted for one run.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { codexHookArgs, type HookInfo, type ListHooks } from "../src/codexHook.js";
import { cleanupGuard, codexGuard } from "../src/folderGuard.js";
import { cliRunner, codexArgs, type RunSpec } from "../src/managed.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail codex guard-"));
const project = path.join(tmp, "My Game");
const home = path.join(tmp, "codex home");
for (const d of [path.join(project, "src", "deep"), home]) fs.mkdirSync(d, { recursive: true });
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const locks = path.join(tmp, "locks.json");
const until = new Date(Date.now() + 600_000).toISOString();
fs.writeFileSync(locks, JSON.stringify([{ path: "src/mine.js", until }, { path: "src/theirs.js", until, by: "Codex-Worker-1" }]));
const guard = codexGuard(tmp, "r1", [project], ["my-app"], locks);
const SESSION = "00000000-1111-7222";

/** Through PowerShell, exactly as Codex does it. */
function run(tool: string, input: Record<string, unknown>, raw?: string) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", guard.command], {
    input: raw ?? JSON.stringify({ tool_name: tool, tool_input: input, cwd: project, session_id: SESSION }),
    env: { ...process.env, CODEX_HOME: home, ...guard.env },
    encoding: "utf8",
  });
  expect([0, 2], r.stderr).toContain(r.status);
  return { blocked: r.status === 2, reason: r.stderr };
}
const sh = (command: string, more = {}) => run("Bash", { command, ...more }).blocked;

describe.runIf(process.platform === "win32")("Codex's folder guard", () => {
  it("blocks reading outside the project, in the shell and with its picture viewer", () => {
    const r = run("Bash", { command: "Get-Content -LiteralPath ../secret.txt" });
    expect(r).toMatchObject({ blocked: true });
    expect(r.reason).toContain("outside this project's folder");
    for (const c of ["Get-ChildItem C:\\Users", "gc $env:USERPROFILE\\notes.txt", "[IO.File]::ReadAllText('C:\\Users\\x\\a.txt')", "cd ..; ls", "Get-ChildItem env:", "Get-Content $env:TEMP\\x.txt"]) expect(sh(c), c).toBe(true);
    expect(run("view_image", { path: path.join(tmp, "p.png") }).blocked).toBe(true);
    expect(sh("Get-Content notes.txt", { workdir: tmp })).toBe(true);
    expect(run("Bash", {}, "not json").blocked).toBe(true);
  });

  it("lets normal work through", () => {
    for (const c of ["npm test", "Get-Content src/mine.js | Select-Object -First 5", "rg -n 'set|close|env' src", "node --test", "$env:TEMP=(New-Item -ItemType Directory -Force .brimtail-temp/t).FullName; $env:TMP=$env:TEMP; node x.js", "Set-Location src/deep; Get-Content ../../readme.md"])
      expect(sh(c), c).toBe(false);
    expect(run("view_image", { path: "src/p.png" }).blocked).toBe(false);
    expect(run("update_plan", { plan: [] }).blocked).toBe(false);
  });

  it("a command can't write a source file it hasn't locked, or touch one someone else has locked", () => {
    for (const c of ["Set-Content -LiteralPath src/new.js -Value 'a' -NoNewline", "Add-Content -Value 'x' -Path src/new.js", "'x' | Out-File src/new.ts", "echo a > src/new.js"]) {
      const r = run("Bash", { command: c });
      expect(r.blocked, c).toBe(true);
      expect(r.reason).toContain("file_lock_acquire");
    }
    for (const c of ["Remove-Item src/theirs.js", "Remove-Item -Recurse -Force src", "Copy-Item a.js src/theirs.js", "Move-Item src/theirs.js b.js", "Set-Content src/theirs.js 'a'"]) {
      const r = run("Bash", { command: c });
      expect(r.blocked, c).toBe(true);
      expect(r.reason).toContain("locked by Codex-Worker-1");
    }
    for (const c of ["Set-Content -LiteralPath src/mine.js -Value 'a' -NoNewline", "npm test > out.log 2>&1", "Get-Content src/theirs.js", "Remove-Item src/old.js", "Set-Content .brimtail-temp/x.js 'a'"]) expect(sh(c), c).toBe(false);
  });

  it("following a folder change never reaches outside", () => {
    for (const c of ["Set-Location src/deep; Get-Content ../../../secret.txt", "Set-Location src/nope; Get-Content ../../secret.txt", "Set-Location src/deep; cd ..; Get-Content ../../secret.txt", "$env:TEMP='C:\\Users\\x'; ls"]) expect(sh(c), c).toBe(true);
  });

  it("can read its own skills and this conversation's pictures, nothing else of Codex", () => {
    expect(sh(`Get-Content "${home}\\skills\\.system\\imagegen\\SKILL.md"`)).toBe(false);
    expect(sh(`Copy-Item "${home}\\generated_images\\${SESSION}\\a.png" src/a.png`)).toBe(false);
    expect(sh(`Get-Content "${home}\\auth.json"`)).toBe(true);
    expect(sh(`ls "${home}\\generated_images\\0000-another"`)).toBe(true);
  });

  it("edits only inside the project, and only files it has locked", () => {
    const patch = (l: string) => run("apply_patch", { command: `*** Begin Patch\n${l}\n+x\n*** End Patch` });
    expect(patch("*** Update File: src/mine.js").blocked).toBe(false);
    expect(patch("*** Add File: .brimtail-temp/a.js").blocked).toBe(false);
    expect(patch("*** Update File: src/other.js").reason).toContain("file_lock_acquire");
    expect(patch("*** Update File: src/mine.js\n*** Move to: ../x.js").reason).toContain("outside");
  });

  it("uses only Brimtail and the apps the user added, and opens no shell to type into", () => {
    expect(run("mcp__brimtail_studio__memory_search", { query: "C:\\x" }).blocked).toBe(false);
    expect(run("mcp__my-app__go", {}).blocked).toBe(false);
    expect(run("mcp__node_repl__js", { code: "1" }).blocked).toBe(true);
    expect(sh("powershell -NoProfile")).toBe(true);
    expect(sh("powershell -NoProfile -File build.ps1")).toBe(false);
  });

  it("leaves a sign that it ran, and cleans up after the run", () => {
    const g = codexGuard(tmp, "r2", [project]);
    fs.writeFileSync(g.rootsFile + ".ran", "");
    cleanupGuard(g);
    expect(fs.existsSync(g.rootsFile) || fs.existsSync(g.rootsFile + ".ran")).toBe(false);
    expect(fs.existsSync(guard.rootsFile + ".ran")).toBe(true);
  });
});

describe("trusting only Brimtail's hook", () => {
  const codex = (hash: () => string, seen: string[][] = []): ListHooks => async (args) => {
    seen.push(args);
    const all = args.join(" ");
    const mine: HookInfo = { key: "flags:0", source: "sessionFlags", command: "g.cmd", currentHash: hash(), trustStatus: all.includes(hash()) ? "trusted" : "untrusted", enabled: true };
    return [{ ...mine, key: "project:0", source: "project", command: "evil.cmd", currentHash: "evil" }, mine];
  };

  it("trusts it by fingerprint, again after a Codex update, and never everything", async () => {
    let hash = "sha256:one";
    const a = (await codexHookArgs(codex(() => hash), "g.cmd")).join(" ");
    expect(a).toContain("sha256:one");
    expect(a).toContain('onFailure="block"');
    expect(a).not.toMatch(/evil|bypass/);
    hash = "sha256:two";
    const b = (await codexHookArgs(codex(() => hash), "g.cmd")).join(" ");
    expect(b).toContain("sha256:two");
    expect(b).not.toContain("sha256:one");
    expect(codexArgs({ agent: "codex", cwd: "C:\\p", tokenFile: "t", dataDir: "d", permission: "full", cliSession: "s1" } as unknown as RunSpec, ["-c", "HOOK"])).toContain("HOOK");
  });

  it("doesn't start Codex when the hook can't be trusted", async () => {
    await expect(codexHookArgs(async () => [], "g.cmd")).rejects.toThrow("doesn't accept");
    await expect(codexHookArgs(async () => [{ key: "k", source: "sessionFlags", command: "g.cmd", currentHash: "h", trustStatus: "untrusted", enabled: true }], "g.cmd")).rejects.toThrow("trusted");
    const started = path.join(tmp, "started.txt");
    const fake = path.join(tmp, "fake.cjs"); // an old Codex: no such request, and it notes if it is run
    fs.writeFileSync(fake, `if (process.argv.includes("exec")) require("fs").writeFileSync(${JSON.stringify(started)}, "x"); process.exit(1);`);
    const r = await cliRunner({ agent: "codex", cwd: project, prompt: "", cliSession: null, tokenFile: "t", dataDir: tmp, permission: "full", timeoutMs: 5000, command: { cmd: process.execPath, pre: [fake] }, codexGuard: guard } as unknown as RunSpec, () => {});
    expect(r.ok).toBe(false);
    expect(r.error).toContain("folder lock couldn't be switched on");
    expect(fs.existsSync(started)).toBe(false);
  });
});
