// Phase 7: chat threads/mentions/attachments, and failure paths (C10): what happens when things
// go wrong — crashed runs, missing files, corrupted snapshots, stopped agents, revoked keys,
// clashing agents, limits — must be safe, recorded, and never leak across projects.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createProject, revokeSession, updateProject } from "../src/domains/projects.js";
import { createConversation, getThread, listMessages, sendMessage, updateConversation } from "../src/domains/messages.js";
import * as snap from "../src/domains/snapshots.js";
import * as health from "../src/domains/health.js";
import * as jobs from "../src/domains/jobs.js";
import * as art from "../src/domains/artifacts.js";
import { ManagedCoordinator, updateManagedSettings, type RunOutcome, type Runner } from "../src/managed.js";
import { ADMIN } from "../src/adminApi.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await tick(20);
}

function withFolder() {
  const seed = seedTwoProjects(env.s);
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  fs.writeFileSync(path.join(folder, "app.py"), "print('hi')\n");
  updateProject(env.s, seed.A.id, { root_path: folder });
  return { ...seed, folder };
}

describe("chat threads, mentions and attachments", () => {
  it("replies join the parent's thread and conversation; replies to replies stay in the same thread", () => {
    const seed = withFolder();
    const c1 = createConversation(env.s, seed.A.id, { title: "One" });
    const c2 = createConversation(env.s, seed.A.id, { title: "Two" });
    const old = sendMessage(env.s, seed.A.id, { conversation_id: c1.id, body: "Old question" });
    const root = sendMessage(env.s, seed.A.id, { conversation_id: c2.id, body: "Plan for the login page?" }); // Two is now the current chat
    // A reply aimed at a thread in an old chat lands in the current chat instead (old chats are off-limits).
    expect(call(env.s, seed.aClaude, "agent_send_message", { body: "late answer", reply_to: old.id })).toMatchObject({ conversation_id: c2.id, reply_to: null });
    const r1 = call(env.s, seed.aClaude, "agent_send_message", { body: "Here's my plan", reply_to: root.id });
    expect(r1).toMatchObject({ conversation_id: c2.id, reply_to: root.id });
    const r2 = call(env.s, seed.aCodex, "agent_send_message", { body: "Agreed", reply_to: r1.id });
    expect(r2.reply_to).toBe(root.id);
    expect(getThread(env.s, seed.A.id, r2.id).map((m) => m.id)).toEqual([root.id, r1.id, r2.id]);
    expect(listMessages(env.s, seed.A.id, c2.id).find((m) => m.id === root.id)!.reply_count).toBe(2);
    // Another project's message can't be replied to.
    expectCode(() => call(env.s, seed.bClaude, "agent_send_message", { body: "x", reply_to: root.id }), "not_found");
    expectCode(() => sendMessage(env.s, seed.A.id, { conversation_id: c1.id, body: "x", reply_to: root.id }), "invalid");
  });

  it("records mentions, and attachments must be this project's artifacts", () => {
    const seed = withFolder();
    const m = sendMessage(env.s, seed.A.id, { body: "@codex please check, cc @Claude. Not an email: a@codex.com" });
    expect((m.metadata as any).mentions.sort()).toEqual(["claude", "codex"]);
    const a = ADMIN["messages.attach"](env.s, { project_id: seed.A.id, filename: "shot.png", data_base64: Buffer.from([1, 2, 3]).toString("base64") }) as any;
    expect(a.status).toBe("approved"); // an attachment doesn't need review
    const sent = sendMessage(env.s, seed.A.id, { recipient: "codex", body: "see attached", attachments: [a.id] });
    expect((sent.metadata as any).attachments).toEqual([a.id]);
    const other = art.shareArtifact(env.s, seed.B.id, { title: "B's", content: "secret plan", filename: "b.md" });
    expectCode(() => sendMessage(env.s, seed.A.id, { body: "x", attachments: [other.id] }), "not_found");
    expectCode(() => call(env.s, seed.aClaude, "agent_send_message", { body: "x", attachments: [other.id] }), "not_found");
    // Agents can't upload raw bytes; they share by path or text.
    expectCode(() => art.shareArtifact(env.s, seed.A.id, { title: "x", data_base64: "AAAA", filename: "x.bin" }, { actor: "claude", sessionId: null }), "forbidden");
    // Nobody was asked to review the attachment.
    expect(JSON.stringify(call(env.s, seed.aClaude, "agent_read_inbox", {}))).not.toContain("artifact_review");
  });
});

describe("failure paths: stopped, revoked and clashing agents", () => {
  it("the emergency stop blocks every agent tool, including the new ones", () => {
    const seed = withFolder();
    env.s.updateSettings({ halted: true });
    for (const [tool, args] of [
      ["artifact_share", { title: "x", content: "y", filename: "y.txt" }],
      ["artifact_list", {}],
      ["project_health", {}],
      ["checkpoint_save", { summary: "x" }],
      ["agent_send_message", { body: "hi" }],
    ] as const)
      expectCode(() => call(env.s, seed.aClaude, tool, args), "halted");
    env.s.updateSettings({ halted: false });
    expect(call(env.s, seed.aClaude, "artifact_list", {})).toEqual([]);
  });

  it("a revoked key stops working at once", () => {
    const seed = withFolder();
    revokeSession(env.s, seed.aClaudeId);
    expectCode(() => call(env.s, seed.aClaude, "artifact_list", {}), "unauthorized");
    expectCode(() => call(env.s, seed.aClaude, "session_whoami", {}), "unauthorized");
  });

  it("two agents can't hold the same file lock or claim the same task", () => {
    const seed = withFolder();
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "app.py" });
    const e = (() => { try { call(env.s, seed.aClaude, "file_lock_acquire", { path: "APP.PY" }); } catch (x) { return x as any; } })();
    expect(e?.code).toBeTruthy();
    expect(call(env.s, seed.aClaude, "file_lock_check", { path: "app.py" })).toMatchObject({ locked: true });
    const t = call(env.s, seed.aCodex, "task_create", { title: "Shared", assigned_agent: "codex" });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    const e2 = (() => { try { call(env.s, seed.aClaude, "task_claim", { task_id: t.id }); } catch (x) { return x as any; } })();
    expect(e2?.code).toBeTruthy();
  });

  it("agents stop at the conversation turn limit; the user can still write and raise it", () => {
    const seed = withFolder();
    const c = createConversation(env.s, seed.A.id, { title: "Short", max_turns: 2 });
    call(env.s, seed.aClaude, "agent_send_message", { body: "1", conversation_id: c.id });
    call(env.s, seed.aCodex, "agent_send_message", { body: "2", conversation_id: c.id });
    expectCode(() => call(env.s, seed.aClaude, "agent_send_message", { body: "3", conversation_id: c.id }), "limit");
    // A reply in a thread of that conversation is limited too.
    const root = listMessages(env.s, seed.A.id, c.id)[0];
    expectCode(() => call(env.s, seed.aClaude, "agent_send_message", { body: "3", reply_to: root.id }), "limit");
    sendMessage(env.s, seed.A.id, { conversation_id: c.id, body: "user can still write" });
    updateConversation(env.s, seed.A.id, c.id, { max_turns: 10 });
    expect(call(env.s, seed.aClaude, "agent_send_message", { body: "3", conversation_id: c.id }).id).toBeTruthy();
  });
});

describe("failure paths: crashed and broken runs", () => {
  const outcome = (o: Partial<RunOutcome> = {}): RunOutcome => ({ ok: true, cliSession: "cli-1", result: "done", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, ...o });

  it("a CLI that crashes (or whose runner throws) is recorded as failed, and the next wake still works", async () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
    const p = createProject(env.s, { name: "M", root_path: folder });
    updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: false } });
    let n = 0;
    const runner: Runner = async () => {
      n++;
      if (n === 1) throw new Error("spawn EPERM");
      if (n === 2) return outcome({ ok: false, error: "exit code 3", output: "Traceback..." });
      return outcome();
    };
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
    coordinators.push(c);
    const runs = () => env.s.db.all<any>("SELECT status, error FROM managed_runs WHERE project_id = ? ORDER BY started_at, rowid", p.id);
    sendMessage(env.s, p.id, { recipient: "claude", body: "go 1" });
    await until(() => runs().length === 1 && runs()[0].status !== "running");
    sendMessage(env.s, p.id, { recipient: "claude", body: "go 2" });
    await until(() => runs().length === 2 && runs()[1].status !== "running");
    sendMessage(env.s, p.id, { recipient: "claude", body: "go 3" });
    await until(() => runs().length === 3 && runs()[2].status !== "running");
    expect(runs().map((r) => r.status)).toEqual(["failed", "failed", "succeeded"]);
    expect(runs()[0].error).toContain("EPERM");
    // The run's key was rotated: the file is gone.
    expect(fs.readdirSync(env.dir).some((f) => f.endsWith(".token"))).toBe(false);
  });

  it("a test runner that crashes doesn't leave the project stuck as 'running'", async () => {
    const seed = withFolder();
    health.updateHealthConfig(env.s, seed.A.id, { test_command: "npm test" });
    await expect(health.runHealthCheck(env.s, seed.A.id, "tests", { runner: async () => { throw new Error("powershell missing"); } })).rejects.toThrow("powershell missing");
    expect(health.isRunning(seed.A.id).tests).toBe(false);
    const ok = await health.runHealthCheck(env.s, seed.A.id, "tests", { runner: async () => ({ code: 0, output: "3 passed" }) });
    expect(ok.ok).toBe(true);
  });

  it("an audit whose output isn't JSON is recorded as unreadable, and security stays unknown", async () => {
    const seed = withFolder();
    fs.writeFileSync(path.join(seed.folder, "package.json"), "{}");
    const r = await health.runHealthCheck(env.s, seed.A.id, "audit", { runner: async () => ({ code: 1, output: "npm ERR! network" }) });
    expect(r.ok).toBe(false);
    expect(health.projectHealth(env.s, seed.A.id).metrics.find((m) => m.key === "security")!.score).toBeNull();
  });
});

describe("failure paths: missing and damaged files", () => {
  it("a deleted project folder makes snapshot jobs fail with a clear message and move on", async () => {
    const seed = withFolder();
    const j = jobs.createJob(env.s, seed.A.id, { name: "Snap", kind: "snapshot", every_minutes: 60 });
    fs.rmSync(seed.folder, { recursive: true, force: true });
    const r = await jobs.runJob(env.s, seed.A.id, j.id);
    expect(r.last_status).toBe("failed");
    expect(r.last_output).toMatch(/doesn't exist/);
    expect(Date.parse(r.next_run_at!)).toBeGreaterThan(Date.now());
    // Agent checkpoints still save even though no snapshot can be taken.
    expect(call(env.s, seed.aClaude, "checkpoint_save", { summary: "still fine" }).id).toBeTruthy();
    await new Promise((res) => setImmediate(res));
  });

  it("a damaged snapshot is reported, not crashed on; a missing file copy is skipped on restore", () => {
    const seed = withFolder();
    const s1 = snap.createSnapshot(env.s, seed.A.id, {});
    fs.writeFileSync(path.join(seed.folder, "app.py"), "changed\n");
    // Remove the stored copy of app.py.
    const blobs = path.join(env.dir, "snapshots", seed.A.id, "blobs");
    for (const d of fs.readdirSync(blobs)) fs.rmSync(path.join(blobs, d), { recursive: true });
    const r = snap.restoreSnapshot(env.s, seed.A.id, s1.id, { files: ["app.py"] });
    expect(r.skipped).toEqual([{ path: "app.py", reason: "the stored copy is missing" }]);
    expect(fs.readFileSync(path.join(seed.folder, "app.py"), "utf8")).toBe("changed\n");
    // Damaged file list.
    fs.writeFileSync(path.join(env.dir, "snapshots", seed.A.id, `${s1.id}.json`), "{not json");
    expectCode(() => snap.compareSnapshots(env.s, seed.A.id, s1.id), "not_found");
    expectCode(() => snap.restoreSnapshot(env.s, seed.A.id, s1.id, { files: "all" }), "not_found");
    // New snapshots still work after a damaged one.
    expect(snap.createSnapshot(env.s, seed.A.id, {}).file_count).toBe(1);
  });

  it("an artifact whose stored copy disappeared gives a clear error", () => {
    const seed = withFolder();
    const a = call(env.s, seed.aClaude, "artifact_share", { title: "Log", content: "ok", filename: "x.log" });
    fs.rmSync(path.join(env.dir, "artifacts", seed.A.id, a.id), { recursive: true, force: true });
    expectCode(() => call(env.s, seed.aCodex, "artifact_get", { artifact_id: a.id }), "not_found");
    expect(call(env.s, seed.aCodex, "artifact_list", {}).length).toBe(1);
  });

  it("restoring a snapshot refuses files outside the snapshot, and other projects' snapshots", () => {
    const seed = withFolder();
    const s1 = snap.createSnapshot(env.s, seed.A.id, {});
    expectCode(() => snap.restoreSnapshot(env.s, seed.A.id, s1.id, { files: ["../evil.txt"] }), "invalid");
    expectCode(() => snap.restoreSnapshot(env.s, seed.A.id, s1.id, {}), "invalid");
    expectCode(() => snap.restoreSnapshot(env.s, seed.B.id, s1.id, { files: "all" }), "not_found");
  });
});

describe("failure paths: secrets and sizes", () => {
  it("with the credential blocker on, artifacts that look like secrets are refused", () => {
    const seed = withFolder();
    env.s.updateSettings({ block_secrets: true });
    expectCode(() => call(env.s, seed.aClaude, "artifact_share", { title: "env", content: "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789", filename: ".env.txt" }), "invalid");
    env.s.updateSettings({ block_secrets: false });
    expect(call(env.s, seed.aClaude, "artifact_share", { title: "env", content: "password=test123", filename: "notes.txt" }).id).toBeTruthy();
  });

  it("refuses more than 10 attachments and empty content", () => {
    const seed = withFolder();
    const ids = Array.from({ length: 11 }, (_, i) => art.shareArtifact(env.s, seed.A.id, { title: `a${i}`, content: "x", filename: "a.txt", attachment: true }).id);
    expectCode(() => sendMessage(env.s, seed.A.id, { body: "x", attachments: ids }), "invalid");
    expectCode(() => art.shareArtifact(env.s, seed.A.id, { title: "e", content: "", filename: "e.txt" }), "invalid");
  });
});
