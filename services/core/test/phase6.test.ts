// Phase 6: shared artifacts, Time Machine, Project Health, analytics, scheduled jobs, line diff.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { updateProject } from "../src/domains/projects.js";
import * as snap from "../src/domains/snapshots.js";
import * as health from "../src/domains/health.js";
import * as jobs from "../src/domains/jobs.js";
import { analytics } from "../src/domains/analytics.js";
import { diffLines } from "../src/textDiff.js";
import { ADMIN } from "../src/adminApi.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

function withFolder() {
  const seed = seedTwoProjects(env.s);
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  fs.writeFileSync(path.join(folder, "app.py"), "print('hi')\n");
  fs.mkdirSync(path.join(folder, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(folder, "node_modules", "x", "big.js"), "skip me");
  updateProject(env.s, seed.A.id, { root_path: folder });
  return { ...seed, folder };
}

describe("line diff", () => {
  it("finds added and removed lines and keeps line numbers", () => {
    const d = diffLines("a\nb\nc\nd", "a\nB\nc\nd\ne");
    expect(d.removed).toBe(1);
    expect(d.added).toBe(2);
    expect(d.lines.find((l) => l.op === "-")).toMatchObject({ text: "b", a: 2 });
    expect(d.lines.find((l) => l.op === "+" && l.text === "e")).toMatchObject({ b: 5 });
    expect(diffLines("same", "same").lines.every((l) => l.op === "=")).toBe(true);
  });
});

describe("shared artifacts", () => {
  it("keeps versions, asks the other agent to review, blocks self-approval and stays in its project", () => {
    const seed = withFolder();
    fs.writeFileSync(path.join(seed.folder, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    const a = call(env.s, seed.aClaude, "artifact_share", { title: "Login mockup", path: "shot.png", note: "first try" });
    expect(a.version).toBe(1);
    const result = call(env.s, seed.aCodex, "artifact_get", { artifact_id: a.id });
    const [metadata, image] = result.__mcp_content;
    const got = JSON.parse(metadata.text);
    expect(image).toEqual({ type: "image", mimeType: "image/png", data: fs.readFileSync(path.join(seed.folder, "shot.png"), "base64") });
    expect(metadata.text).not.toContain(image.data);
    expect(got.kind).toBe("image");
    expect(got.content.text).toBeNull();
    expect(fs.existsSync(got.content.stored_path)).toBe(true);
    expect(got.content.open_path).toBe(path.join(seed.folder, "shot.png")); // the project copy, unchanged
    // The other agent was asked to review.
    const inbox = call(env.s, seed.aCodex, "agent_read_inbox", {});
    expect(JSON.stringify(inbox)).toContain(a.id);

    expectCode(() => call(env.s, seed.aClaude, "artifact_review", { artifact_id: a.id, verdict: "approved" }), "forbidden");
    expectCode(() => call(env.s, seed.aCodex, "artifact_review", { artifact_id: a.id, verdict: "changes_requested" }), "invalid");
    call(env.s, seed.aCodex, "artifact_review", { artifact_id: a.id, verdict: "changes_requested", comment: "Bigger button" });

    // A new version: the old one stays, and the status goes back to in_review.
    fs.writeFileSync(path.join(seed.folder, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]));
    const v2 = call(env.s, seed.aClaude, "artifact_share", { artifact_id: a.id, path: "shot.png" });
    expect(v2).toMatchObject({ version: 2, status: "in_review" });
    const old = call(env.s, seed.aCodex, "tools_use", { name: "artifact_get", arguments: { artifact_id: a.id, version: 1 } });
    expect(old.__mcp_content[1]).toEqual(image);
    expectCode(() => call(env.s, seed.bClaude, "tools_use", { name: "artifact_get", arguments: { artifact_id: a.id, version: 1 } }), "not_found");
    const full = ADMIN["artifacts.get"](env.s, { project_id: seed.A.id, id: a.id }) as any;
    expect(full.versions.map((v: any) => v.version)).toEqual([2, 1]);
    expect((ADMIN["artifacts.compare"](env.s, { project_id: seed.A.id, id: a.id, from: 1, to: 2 }) as any).same).toBe(false);
    call(env.s, seed.aCodex, "artifact_review", { artifact_id: a.id, verdict: "approved" });
    expect((ADMIN["artifacts.get"](env.s, { project_id: seed.A.id, id: a.id }) as any).status).toBe("approved");

    // Text artifacts and diffs between versions.
    const log = call(env.s, seed.aCodex, "artifact_share", { title: "Test log", kind: "log", content: "1 passed\n0 failed\n", filename: "run.log" });
    call(env.s, seed.aCodex, "artifact_share", { artifact_id: log.id, content: "2 passed\n0 failed\n", filename: "run.log" });
    const cmp = ADMIN["artifacts.compare"](env.s, { project_id: seed.A.id, id: log.id, from: 1, to: 2 }) as any;
    expect(cmp).toMatchObject({ text: true, added: 1, removed: 1 });

    // Paths outside the project and other projects' artifacts are refused.
    expectCode(() => call(env.s, seed.aClaude, "artifact_share", { title: "x", path: "../outside.txt" }), "invalid");
    expectCode(() => call(env.s, seed.bClaude, "artifact_get", { artifact_id: a.id }), "not_found");
    expectCode(() => call(env.s, seed.aClaude, "artifact_share", { title: "both", path: "app.py", content: "x" }), "invalid");

    // Shared by the user: an agent is asked only if the user chose one.
    const mine = ADMIN["artifacts.share"](env.s, { project_id: seed.A.id, title: "My sketch", content: "idea", filename: "idea.md" }) as any;
    expect(JSON.stringify(call(env.s, seed.aClaude, "agent_read_inbox", {}))).not.toContain(mine.id);
    const asked = ADMIN["artifacts.share"](env.s, { project_id: seed.A.id, title: "Please check", content: "idea 2", filename: "idea2.md", review_by: "claude" }) as any;
    expect(JSON.stringify(call(env.s, seed.aClaude, "agent_read_inbox", {}))).toContain(asked.id);
    expect(JSON.stringify(call(env.s, seed.aCodex, "agent_read_inbox", {}))).not.toContain(asked.id);
    expectCode(() => ADMIN["artifacts.share"](env.s, { project_id: seed.A.id, title: "x", content: "y", filename: "y.md", review_by: "gemini" }), "invalid");
  });
});

describe("Time Machine", () => {
  it("snapshots files and state, compares, diffs, restores with a safety snapshot and keeps newer work", () => {
    const seed = withFolder();
    const t = call(env.s, seed.aClaude, "task_create", { title: "Feature", assigned_agent: "claude" });
    const s1 = snap.createSnapshot(env.s, seed.A.id, { label: "Start" });
    expect(s1.file_count).toBe(1); // node_modules skipped
    // Change things after the snapshot.
    fs.writeFileSync(path.join(seed.folder, "app.py"), "print('changed')\n");
    fs.writeFileSync(path.join(seed.folder, "new.py"), "x = 1\n");
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    const later = call(env.s, seed.aClaude, "task_create", { title: "Later task" });

    const cmp = snap.compareSnapshots(env.s, seed.A.id, s1.id, "current");
    expect(cmp).toMatchObject({ added: ["new.py"], modified: ["app.py"], removed: [] });
    const d = snap.snapshotFileDiff(env.s, seed.A.id, s1.id, "app.py");
    expect(d).toMatchObject({ binary: false, added: 1, removed: 1 });

    expectCode(() => snap.restoreSnapshot(env.s, seed.A.id, s1.id, { files: "all" }, { actor: "claude", sessionId: null }), "forbidden");
    const r = snap.restoreSnapshot(env.s, seed.A.id, s1.id, { files: "all", tasks: true });
    expect(r.restored).toEqual(["app.py"]);
    expect(fs.readFileSync(path.join(seed.folder, "app.py"), "utf8")).toBe("print('hi')\n");
    expect(fs.existsSync(path.join(seed.folder, "new.py"))).toBe(true); // newer file kept (remove_new not set)
    expect(r.tasks_restored).toBe(1);
    const back = (ADMIN["tasks.get"](env.s, { project_id: seed.A.id, id: t.id }) as any);
    expect(back.task.status).not.toBe("in_progress");
    expect(back.events.some((e: any) => e.kind === "restored")).toBe(true);
    expect((ADMIN["tasks.get"](env.s, { project_id: seed.A.id, id: later.id }) as any).task.title).toBe("Later task"); // later task untouched

    // The safety snapshot holds the newer work.
    const safety = snap.getSnapshot(env.s, seed.A.id, r.safety_snapshot);
    expect(safety.kind).toBe("before_restore");
    expect(snap.snapshotFileDiff(env.s, seed.A.id, safety.id, "app.py").removed).toBe(1);

    // Copy to a new folder (the non-git "branch").
    const ex = snap.exportSnapshot(env.s, seed.A.id, s1.id, "copy-of-start");
    expect(fs.readFileSync(path.join(ex.path, "app.py"), "utf8")).toBe("print('hi')\n");
    expectCode(() => snap.exportSnapshot(env.s, seed.A.id, s1.id, "copy-of-start"), "conflict");
    // Other projects can't see it.
    expectCode(() => snap.getSnapshot(env.s, seed.B.id, s1.id), "not_found");
  });

  it("skips files an agent has locked, and an agent checkpoint takes a snapshot", async () => {
    const seed = withFolder();
    const s1 = snap.createSnapshot(env.s, seed.A.id, {});
    fs.writeFileSync(path.join(seed.folder, "app.py"), "changed\n");
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "app.py" });
    const r = snap.restoreSnapshot(env.s, seed.A.id, s1.id, { files: ["app.py"] });
    expect(r.skipped).toEqual([{ path: "app.py", reason: "locked by an agent" }]);
    expect(fs.readFileSync(path.join(seed.folder, "app.py"), "utf8")).toBe("changed\n");

    const before = snap.listSnapshots(env.s, seed.A.id).length;
    fs.writeFileSync(path.join(seed.folder, "app.py"), "changed again\n");
    call(env.s, seed.aClaude, "checkpoint_save", { summary: "Halfway" });
    await new Promise((r) => setImmediate(r));
    const list = snap.listSnapshots(env.s, seed.A.id);
    expect(list.length).toBe(before + 1);
    expect(list[0]).toMatchObject({ kind: "checkpoint", label: "Halfway" });
  });

  it("keeps only the newest automatic snapshots and drops unused file copies", () => {
    const seed = withFolder();
    snap.updateTmSettings(env.s, seed.A.id, { keep_auto: 3 });
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(seed.folder, "app.py"), `v${i}\n`);
      snap.createSnapshot(env.s, seed.A.id, { kind: "auto" });
    }
    snap.createSnapshot(env.s, seed.A.id, { kind: "manual" });
    const list = snap.listSnapshots(env.s, seed.A.id);
    expect(list.filter((x) => x.kind === "auto").length).toBe(3);
    expect(list.filter((x) => x.kind === "manual").length).toBe(1);
    const blobs = path.join(env.dir, "snapshots", seed.A.id, "blobs");
    const count = fs.readdirSync(blobs).reduce((n, d) => n + fs.readdirSync(path.join(blobs, d)).length, 0);
    expect(count).toBe(3); // v2, v3, v4 (the manual one shares v4)
  });

  it("live workspace lists recent files, what changed since the snapshot, and locks", () => {
    const seed = withFolder();
    snap.createSnapshot(env.s, seed.A.id, {});
    fs.writeFileSync(path.join(seed.folder, "fresh.ts"), "new\n");
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "fresh.ts", reason: "editing" });
    const live = snap.liveChanges(env.s, seed.A.id);
    expect(live.since_snapshot!.added).toEqual(["fresh.ts"]);
    const f = live.recent.find((r) => r.path === "fresh.ts")!;
    expect(f).toMatchObject({ change: "added", locked_by: "codex" });
  });
});

describe("Project Health", () => {
  it("scores only known metrics, with the formula, and records test runs", async () => {
    const seed = withFolder();
    let h = health.projectHealth(env.s, seed.A.id);
    expect(h.metrics.find((m) => m.key === "tests")!.score).toBeNull();
    expect(h.metrics.find((m) => m.key === "security")!.score).toBeNull();
    expect(h.metrics.find((m) => m.key === "docs")!.score).toBe(0);
    expect(h.known_weight).toBe(15); // only documentation is known so far
    expect(h.score).toBe(0);

    await expect(health.runHealthCheck(env.s, seed.A.id, "tests")).rejects.toMatchObject({ code: "invalid" });
    expectCode(() => health.updateHealthConfig(env.s, seed.A.id, { test_command: "npm test" }, { actor: "codex", sessionId: null }), "forbidden");
    health.updateHealthConfig(env.s, seed.A.id, { test_command: "npm test" });
    const pass = async () => ({ code: 0, output: "ℹ tests 12\nℹ pass 12\nℹ fail 0\n" });
    const fail = async () => ({ code: 1, output: "Tests  2 failed | 10 passed (12)" });
    expect((await health.runHealthCheck(env.s, seed.A.id, "tests", { runner: pass })).summary).toMatchObject({ passed: 12, failed: 0 });
    expect((await health.runHealthCheck(env.s, seed.A.id, "tests", { runner: fail })).summary).toMatchObject({ passed: 10, failed: 2 });
    fs.writeFileSync(path.join(seed.folder, "README.md"), "x".repeat(600));
    h = health.projectHealth(env.s, seed.A.id);
    expect(h.metrics.find((m) => m.key === "tests")!.score).toBe(50);
    expect(h.metrics.find((m) => m.key === "docs")!.score).toBe(80);
    expect(h.known_weight).toBe(45);
    expect(h.score).toBe(Math.round((50 * 30 + 80 * 15) / 45));
    expect(h.info.find((i) => i.label.startsWith("Failing"))!.value).toBe(2);

    // Agents can read it.
    expect(call(env.s, seed.aClaude, "project_health", {}).score).toBe(h.score);
  });

  it("reads npm audit and test summaries from common runners", () => {
    expect(health.parseAudit('{"metadata":{"vulnerabilities":{"critical":1,"high":2,"moderate":0,"low":3,"info":0}}}')).toEqual({ critical: 1, high: 2, moderate: 0, low: 3, info: 0 });
    expect(health.parseAudit("not json")).toBeNull();
    expect(health.parseTestCounts("Tests:       1 failed, 11 passed, 12 total")).toEqual({ passed: 11, failed: 1 });
    expect(health.parseTestCounts("==== 3 passed in 0.2s ====")).toEqual({ passed: 3, failed: 0 });
    expect(health.parseTestCounts("no summary here")).toEqual({ passed: null, failed: null });
  });
});

describe("analytics", () => {
  it("reports rates with sample sizes and lists what isn't tracked", () => {
    const seed = withFolder();
    const t = call(env.s, seed.aClaude, "task_create", { title: "One", assigned_agent: "claude", acceptance_criteria: ["works"] });
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    call(env.s, seed.aClaude, "task_update", { task_id: t.id, acceptance_criteria: [{ text: "works", done: true }] });
    call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "done" });
    call(env.s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "good" });
    const a = analytics(env.s, seed.A.id, 30);
    const claude = a.agents.find((x) => x.agent === "claude")!;
    expect(claude.tasks_completed).toBe(1);
    expect(claude.first_pass_review).toMatchObject({ value: 100, n: 1 });
    expect(claude.failed_runs).toMatchObject({ value: null, n: 0 });
    expect(a.completed_by_day.length).toBe(30);
    expect(a.not_tracked.map((x) => x.metric)).not.toContain("Usage per completed task"); // tracked now (per_task)
    expect(a.per_task).toEqual([]);
    // Project B sees nothing of A.
    expect(analytics(env.s, seed.B.id, 30).agents.every((x) => x.tasks_completed === 0)).toBe(true);
  });
});

describe("scheduled jobs", () => {
  it("validates, computes the next run, runs due jobs once, and skips during an emergency stop", async () => {
    const seed = withFolder();
    expectCode(() => jobs.createJob(env.s, seed.A.id, { name: "x", kind: "snapshot" }), "invalid");
    expectCode(() => jobs.createJob(env.s, seed.A.id, { name: "x", kind: "snapshot", every_minutes: 5 }), "invalid");
    expectCode(() => jobs.createJob(env.s, seed.A.id, { name: "x", kind: "snapshot", every_minutes: 60 }, { actor: "claude", sessionId: null }), "forbidden");

    const daily = jobs.nextRun({ every_minutes: null, at_time: "09:30", weekdays: [1] }, new Date(2026, 11, 2, 10, 0)); // Wed 2 Dec 2026, 10:00
    expect([daily.getDay(), daily.getHours(), daily.getMinutes()]).toEqual([1, 9, 30]); // next Monday 09:30

    const j = jobs.createJob(env.s, seed.A.id, { name: "Hourly snapshot", kind: "snapshot", every_minutes: 60 });
    const p = jobs.createJob(env.s, seed.A.id, { name: "Nudge", kind: "agent_prompt", every_minutes: 60, agent: "codex", prompt: "Run the tests and report." });
    // Not due yet.
    expect(await jobs.runDueJobs(env.s, new Date())).toEqual([]);
    const ran = await jobs.runDueJobs(env.s, new Date(Date.now() + 61 * 60_000));
    expect(ran.sort()).toEqual([j.id, p.id].sort());
    expect(jobs.getJob(env.s, seed.A.id, j.id)).toMatchObject({ last_status: "ok" });
    expect(snap.listSnapshots(env.s, seed.A.id)[0]).toMatchObject({ kind: "scheduled", label: "Hourly snapshot" });
    expect(JSON.stringify(call(env.s, seed.aCodex, "agent_read_inbox", {}))).toContain("Run the tests and report.");

    env.s.updateSettings({ halted: true });
    const again = await jobs.runJob(env.s, seed.A.id, j.id);
    expect(again).toMatchObject({ last_status: "skipped" });
    env.s.updateSettings({ halted: false });

    // A failing job records the error and doesn't throw.
    const t = jobs.createJob(env.s, seed.A.id, { name: "Tests", kind: "tests", at_time: "02:00" });
    expect(await jobs.runJob(env.s, seed.A.id, t.id)).toMatchObject({ last_status: "failed" });
    expectCode(() => jobs.getJob(env.s, seed.B.id, t.id), "not_found");
  });
});

describe("tray status", () => {
  it("summarizes agents across projects", () => {
    withFolder();
    const st = ADMIN["tray.status"](env.s, {}) as any;
    expect(st).toMatchObject({ halted: false, running: [] });
    expect(st.text).toContain("No agent running");
  });
});
