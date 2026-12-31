// Working together: no stalls, approvals that stick, review tasks without paperwork,
// evidence artifacts, the right reset time, honest health docs and agent test reports, smaller
// lookups, backups before upgrades, snapshots without evidence copies, and Web Preview polish.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { updateProject } from "../src/domains/projects.js";
import { createConversation, sendMessage } from "../src/domains/messages.js";
import { getTask, handOffTask, listTasks } from "../src/domains/tasks.js";
import { recordUsage, usageStatus } from "../src/domains/usage.js";
import * as health from "../src/domains/health.js";
import * as snap from "../src/domains/snapshots.js";
import * as preview from "../src/domains/preview.js";
import { scoreTask } from "../src/domains/team.js";
import { backupBeforeUpgrade, listBackups } from "../src/backup.js";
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

function withFolder() {
  const seed = seedTwoProjects(env.s);
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  fs.writeFileSync(path.join(folder, "page.js"), "v1\n");
  updateProject(env.s, seed.A.id, { root_path: folder });
  for (const t of [seed.aClaude, seed.aCodex]) call(env.s, t, "agent_share_capabilities", { strengths: ["testing"] });
  return { ...seed, folder };
}
const inbox = (token: string) => call(env.s, token, "agent_read_inbox", { unread_only: true }).messages as any[];

/** Codex builds (task 0), Claude reviews it (task 1, a review task), Codex then polishes (task 2). */
function agreedPlan(seed: ReturnType<typeof withFolder>) {
  const p = call(env.s, seed.aCodex, "plan_propose", {
    title: "Page",
    tasks: [
      { title: "Build page", assigned_agent: "codex", acceptance_criteria: ["page works"] },
      { title: "Review page", assigned_agent: "claude", acceptance_criteria: ["reviewed"], reviews: 0, depends_on: [] },
      { title: "Polish", assigned_agent: "codex", acceptance_criteria: ["polished"], depends_on: [1] },
    ],
  });
  call(env.s, seed.aClaude, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "ok" });
  const ts = listTasks(env.s, seed.A.id, {});
  const by = (t: string) => ts.find((x) => x.title === t)!;
  return { build: by("Build page"), review: by("Review page"), polish: by("Polish") };
}

describe("review tasks: keep the discussion, cut the paperwork", () => {
  it("can't be claimed, rated or sent for review; complete by themselves once the reviewer approves", () => {
    const seed = withFolder();
    const { build, review, polish } = agreedPlan(seed);
    expect(review).toMatchObject({ kind: "review", review_of: build.id });
    expectCode(() => call(env.s, seed.aClaude, "task_claim", { task_id: review.id }), "invalid");
    expectCode(() => call(env.s, seed.aClaude, "task_self_assess", { task_id: review.id, rating: 9 }), "invalid");
    expectCode(() => call(env.s, seed.aClaude, "agent_request_review", { task_id: review.id, summary: "x" }), "invalid");

    // The discussion: Claude asks for changes, Codex answers point by point, Claude is told (and woken).
    call(env.s, seed.aCodex, "task_claim", { task_id: build.id });
    call(env.s, seed.aCodex, "task_update", { task_id: build.id, acceptance_criteria: [{ text: "page works", done: true }], related_files: ["page.js"] });
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "evidence/shot.png" }); // not in the task's file list
    call(env.s, seed.aCodex, "agent_request_review", { task_id: build.id, summary: "ready", files: ["page.js"] });
    inbox(seed.aClaude);
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: build.id, verdict: "changes_requested", notes: "two things", findings: [{ severity: "minor", title: "Button too light" }, { severity: "nit", title: "Font too small" }] });
    const fs1 = call(env.s, seed.aCodex, "task_get", { task_id: build.id }).findings;
    call(env.s, seed.aCodex, "review_respond", {
      task_id: build.id,
      responses: [
        { finding_id: fs1[0].id, status: "fixed", response: "Darkened" },
        { finding_id: fs1[1].id, status: "disputed", response: "Already 32px; compromise 36px" },
      ],
    });
    const told = inbox(seed.aClaude).find((m) => m.body.includes("Answered your findings"));
    expect(told.body).toMatch(/Disputed: "Font too small"\. Already 32px; compromise 36px/);

    // Claude agrees and approves: the work task and the review task both complete; Codex is told Polish is ready.
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: build.id, verdict: "approved", notes: "36px is fine" });
    expect(getTask(env.s, seed.A.id, build.id).status).toBe("completed");
    expect(getTask(env.s, seed.A.id, review.id).status).toBe("completed");
    expect(scoreTask(env.s, getTask(env.s, seed.A.id, review.id))).toBeNull(); // not scored: no work of its own
    // Codex has no other task in progress, so its leftover lock goes too.
    expect(env.s.db.all("SELECT * FROM file_locks WHERE project_id = ?", seed.A.id)).toHaveLength(0);
    // Review coverage leaves the review task out: 1 of 1, not 1 of 2.
    const cov = health.projectHealth(env.s, seed.A.id).metrics.find((m: any) => m.key === "reviews")!;
    expect(cov.detail).toMatch(/^1 of 1 /);
    // Task completion still counts the review task: build + review done, polish not yet.
    expect(health.projectHealth(env.s, seed.A.id).metrics.find((m: any) => m.key === "tasks")!.detail).toMatch(/^2 of 3 /);
    expect(inbox(seed.aCodex).some((m) => m.body.includes(`"Polish" (${polish.id}) is ready`))).toBe(true);
  });
});

describe("handoffs and reviews", () => {
  it("when the work moves to its reviewer, the review task moves to the other agent", () => {
    const seed = withFolder();
    const { build, review } = agreedPlan(seed); // Codex builds, Claude reviews
    call(env.s, seed.aCodex, "task_claim", { task_id: build.id });
    handOffTask(env.s, seed.A.id, build.id, "claude", "Codex is out of usage", { actor: "codex", sessionId: null });
    expect(getTask(env.s, seed.A.id, build.id).assigned_agent).toBe("claude");
    expect(getTask(env.s, seed.A.id, review.id).assigned_agent).toBe("codex"); // nobody reviews their own work
  });
});

describe("no stalls", () => {
  it("finishing a task wakes the agent whose task it unblocks", () => {
    const seed = withFolder();
    const a = call(env.s, seed.aCodex, "task_create", { title: "A", assigned_agent: "codex", acceptance_criteria: ["done"] });
    const b = call(env.s, seed.aCodex, "task_create", { title: "B", assigned_agent: "claude", acceptance_criteria: ["done"], depends_on: [a.id] });
    call(env.s, seed.aCodex, "task_claim", { task_id: a.id });
    inbox(seed.aClaude);
    call(env.s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: a.id, criteria_done: [0], summary: "done" });
    const m = inbox(seed.aClaude).find((x) => x.metadata?.unblocked_by === a.id);
    expect(m.body).toContain(`"B" (${b.id}) is ready`);
  });

  it("smart nudges: only for work in motion, only an agent that can act, at most twice, and a restart doesn't repeat them", async () => {
    const seed = withFolder();
    updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true } });
    const runner: Runner = async () => ({ ok: true, cliSession: "c", result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1 }) as RunOutcome;
    const make = () => {
      const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null, stallIdleMs: 60_000 });
      coordinators.push(c);
      return c;
    };
    const c = make();
    const min = 60_000;
    const t = call(env.s, seed.aCodex, "task_create", { title: "Waiting", assigned_agent: "claude", acceptance_criteria: ["x"] });
    expect(c.checkStalls(Date.now() + 10 * min)).toEqual([]); // planned but nobody started it: no nudge
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id }); // now it's in progress
    expect(c.checkStalls(Date.now())).toEqual([]); // not quiet long enough yet
    expect(c.checkStalls(Date.now() + 2 * min)).toEqual([`${seed.A.id}:claude:${t.id}`]);
    expect(c.checkStalls(Date.now() + 3 * min)).toEqual([]); // not again within 30 minutes
    await new Promise((r) => setTimeout(r, 30));
    expect(c.checkStalls(Date.now() + 40 * min)).toEqual([`${seed.A.id}:claude:${t.id}`]); // second nudge
    await new Promise((r) => setTimeout(r, 30));
    expect(c.checkStalls(Date.now() + 90 * min)).toEqual([]); // twice is enough: you're told instead
    expect(env.s.db.get("SELECT 1 FROM activity_logs WHERE action = 'managed.stuck' AND target_id = ?", t.id)).toBeTruthy();
    expect(make().checkStalls(Date.now() + 200 * min)).toEqual([]); // a restart doesn't start over
    // An agent under its handoff point isn't nudged.
    const t2 = call(env.s, seed.aCodex, "task_create", { title: "Other", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t2.id });
    recordUsage(env.s, { agent_id: "codex", source: "manual", percent_remaining: 1 });
    expect(make().checkStalls(Date.now() + 300 * min)).toEqual([]);
    env.s.updateSettings({ halted: true });
    expect(c.checkStalls(Date.now() + 600 * min)).toEqual([]);
  });

  it("never nudges an agent to review its own work; you're told to reassign it", () => {
    const seed = withFolder();
    updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true } });
    const { build, review } = agreedPlan(seed); // Codex builds, Claude reviews
    call(env.s, seed.aCodex, "task_claim", { task_id: build.id });
    call(env.s, seed.aCodex, "task_update", { task_id: build.id, acceptance_criteria: [{ text: "page works", done: true }] });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: build.id, summary: "ready" });
    env.s.db.run("UPDATE tasks SET assigned_agent = 'codex' WHERE id = ?", review.id); // the old bug: the author holds the review
    env.s.db.run("UPDATE tasks SET status = 'completed' WHERE id = ?", build.id); // the build finished first
    const c = new ManagedCoordinator(env.s, async () => ({}) as RunOutcome, { debounceMs: 10_000, isInstalled: () => true, readCodexUsage: async () => null, stallIdleMs: 60_000 });
    coordinators.push(c);
    const woke = c.checkStalls(Date.now() + 10 * 60_000);
    expect(woke.some((w) => w.endsWith(`codex:${review.id}`))).toBe(false);
    expect(env.s.db.get("SELECT 1 FROM activity_logs WHERE action = 'managed.stuck' AND target_id = ?", review.id)).toBeTruthy();
    // Codex can pass the review task on (no claim needed), but not to itself's work's author…
    expectCode(() => call(env.s, seed.aCodex, "task_transfer", { task_id: review.id, to_agent: "codex", note: "x" }), "invalid");
    call(env.s, seed.aCodex, "task_transfer", { task_id: review.id, to_agent: "claude", note: "I built it" });
    expect(getTask(env.s, seed.A.id, review.id).assigned_agent).toBe("claude");
  });

  it("a reviewer's approval finishes the review task even if it still named the other agent", () => {
    const seed = withFolder();
    const { build, review } = agreedPlan(seed);
    call(env.s, seed.aCodex, "task_claim", { task_id: build.id });
    call(env.s, seed.aCodex, "task_update", { task_id: build.id, acceptance_criteria: [{ text: "page works", done: true }] });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: build.id, summary: "ready" });
    env.s.db.run("UPDATE tasks SET assigned_agent = 'codex' WHERE id = ?", review.id);
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: build.id, verdict: "approved", notes: "good" });
    expect(getTask(env.s, seed.A.id, review.id)).toMatchObject({ status: "completed", assigned_agent: "claude" });
  });

  it("Brimtail's notices about a task go to the conversation where the task was discussed", () => {
    const seed = withFolder();
    const conv = createConversation(env.s, seed.A.id, { title: "Test 3" });
    sendMessage(env.s, seed.A.id, { conversation_id: conv.id, body: "build it" });
    const a = call(env.s, seed.aCodex, "task_create", { title: "A", assigned_agent: "codex", acceptance_criteria: ["done"] });
    call(env.s, seed.aCodex, "task_create", { title: "B", assigned_agent: "claude", acceptance_criteria: ["done"], depends_on: [a.id] });
    call(env.s, seed.aCodex, "task_claim", { task_id: a.id });
    call(env.s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: a.id, criteria_done: [0], summary: "done" });
    const note = env.s.db.get<any>("SELECT conversation_id FROM messages WHERE json_extract(metadata, '$.unblocked_by') = ?", a.id);
    expect(note.conversation_id).toBe(conv.id);
  });

  it("a wake-up held back by the hourly limit isn't lost, and a finished run lets go of leftover locks", async () => {
    const seed = withFolder();
    updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true }, max_runs_per_hour: 1 });
    const runs: string[] = [];
    const runner: Runner = async (spec) => (runs.push(spec.agent), { ok: true, cliSession: "c", result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1 } as RunOutcome);
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null, stallIdleMs: 60 * 60_000 });
    coordinators.push(c);
    const settle = () => new Promise((r) => setTimeout(r, 50));
    expect(c.wake(seed.A.id, "claude", "first").action).toBe("scheduled");
    await settle();
    expect(runs).toEqual(["claude"]);
    // A lock the managed session left behind (no task of its own is open) goes once a run finishes.
    const ses = env.s.db.get<any>("SELECT id FROM sessions WHERE project_id = ? AND agent_id = 'claude' AND managed = 1", seed.A.id);
    env.s.db.run("INSERT INTO file_locks (id, project_id, path, display_path, session_id, agent, exclusive, reason, created_at) VALUES ('lk1', ?, 'shot.png', 'shot.png', ?, 'claude', 1, '', ?)", seed.A.id, ses.id, new Date().toISOString());
    expect(c.wake(seed.A.id, "claude", "second").action).toBe("skipped"); // hourly limit
    expect(c.checkStalls()).toEqual([]); // still at the limit
    updateManagedSettings(env.s, seed.A.id, { max_runs_per_hour: 5 });
    expect(c.checkStalls()).toEqual([`${seed.A.id}:claude`]); // tried again once the limit allows
    await settle();
    expect(runs).toEqual(["claude", "claude"]);
    expect(env.s.db.all("SELECT * FROM file_locks WHERE project_id = ?", seed.A.id)).toHaveLength(0);
  });
});

describe("approvals stick", () => {
  it("a review request after an approval doesn't wipe it unless the reviewed files changed", () => {
    const seed = withFolder();
    const t = call(env.s, seed.aCodex, "task_create", { title: "Page", assigned_agent: "codex", acceptance_criteria: ["works", "styled"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "task_update", { task_id: t.id, related_files: ["page.js"] });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready", files: ["page.js"] });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "good" });
    const again = call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "final", files: ["page.js"] });
    expect(again.approval_stands).toBe(true);
    expect(getTask(env.s, seed.A.id, t.id).last_review?.verdict).toBe("approved");
    fs.writeFileSync(path.join(seed.folder, "page.js"), "v2\n");
    inbox(seed.aClaude);
    const changed = call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "one more change", files: ["page.js"] });
    expect(changed.approval_stands).toBeUndefined();
    expect(inbox(seed.aClaude).at(-1).body).toContain("only these files changed: page.js");
  });
});

describe("evidence artifacts", () => {
  it("screenshots and logs need no review by default; a mockup does, and approving it finishes its review task", () => {
    const seed = withFolder();
    inbox(seed.aClaude);
    const shot = call(env.s, seed.aCodex, "artifact_share", { title: "Desktop", kind: "screenshot", content: "png-ish", filename: "shot.txt" });
    expect(shot.status).toBe("approved");
    expect(inbox(seed.aClaude)).toHaveLength(0);
    const forced = call(env.s, seed.aCodex, "artifact_share", { title: "Log to check", kind: "log", content: "x", filename: "a.log", needs_review: true });
    expect(forced.status).toBe("in_review");

    const work = call(env.s, seed.aCodex, "task_create", { title: "Make mockup", assigned_agent: "codex", acceptance_criteria: ["shared"] });
    const rev = call(env.s, seed.aCodex, "task_create", { title: "Review mockup", assigned_agent: "claude", acceptance_criteria: ["agreed"], review_of: work.id });
    const mock = call(env.s, seed.aCodex, "artifact_share", { title: "Mockup", kind: "mockup", content: "<svg/>", filename: "m.svg", task_id: work.id });
    expect(mock.status).toBe("in_review");
    const overview = ADMIN["overview.get"](env.s, { project_id: seed.A.id }) as any;
    expect(overview.attention.some((x: any) => /2 artifacts waiting for review/.test(x.title))).toBe(true);
    call(env.s, seed.aClaude, "artifact_review", { artifact_id: mock.id, verdict: "approved", comment: "good" });
    expect(getTask(env.s, seed.A.id, rev.id).status).toBe("completed");
  });
});

describe("usage, health, lookups, backups, snapshots", () => {
  it("shows the reset of the limit that's about to run out", () => {
    const weekly = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const five = new Date(Date.now() + 3_600_000).toISOString();
    recordUsage(env.s, { agent_id: "claude", source: "manual", percent_remaining: 40, weekly_percent_remaining: 6, reset_at: five, weekly_reset_at: weekly });
    expect(usageStatus(env.s, "claude")).toMatchObject({ tightest: "weekly", tightest_reset_at: weekly });
  });

  it("Project Health ignores Brimtail's own rule files and counts test runs the agents report", () => {
    const seed = withFolder();
    for (const f of ["AGENTS.md", "CLAUDE.md", "notes.md"]) fs.writeFileSync(path.join(seed.folder, f), "x");
    const docs = health.projectHealth(env.s, seed.A.id).metrics.find((m) => m.key === "docs")!;
    expect(docs.detail).toContain("1 Markdown file");
    call(env.s, seed.aCodex, "test_report", { command: "playwright checks", passed: true, tests_passed: 12, tests_failed: 0 });
    const tests = health.projectHealth(env.s, seed.A.id).metrics.find((m) => m.key === "tests")!;
    expect(tests.score).toBe(100);
    expect(tests.detail).toContain("reported by codex");
  });

  it("task_get and skill cards stay small", () => {
    const seed = withFolder();
    const t = call(env.s, seed.aCodex, "task_create", { title: "T", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    for (let i = 0; i < 20; i++) call(env.s, seed.aCodex, "task_update", { task_id: t.id, progress: `step ${i}` });
    const got = call(env.s, seed.aCodex, "task_get", { task_id: t.id });
    expect(got.history.length).toBeLessThanOrEqual(12);
    expect(got.history_total).toBeGreaterThan(12);
    env.s.db.run("INSERT INTO agent_detected (agent_id, tools, plugins, skills, mcp_servers, source, detected_at) VALUES ('claude', ?, '[]', ?, '[]', 'run', ?)", JSON.stringify(Array.from({ length: 85 }, (_, i) => `Tool${i}`)), JSON.stringify(Array.from({ length: 40 }, (_, i) => `skill${i}`)), new Date().toISOString());
    const caps = call(env.s, seed.aCodex, "agent_get_capabilities", { full: true });
    expect(caps.agents.claude.installed.counts).toEqual({ plugins: 0, skills: 40, mcp_servers: 0, tools: 85 });
    expect(caps.agents.claude.installed.skills.length).toBe(20);
    expect(caps.agents.claude.installed.tools).toBeUndefined();
  });

  it("saves a copy of the database before an upgrade", () => {
    backupBeforeUpgrade(env.dir, env.s.db.raw);
    expect(listBackups(env.s).some((b) => b.kind === "before-upgrade")).toBe(true);
  });

  it("snapshots leave out the agents' .brimtail-artifacts copies", () => {
    const seed = withFolder();
    fs.mkdirSync(path.join(seed.folder, ".brimtail-artifacts"));
    fs.writeFileSync(path.join(seed.folder, ".brimtail-artifacts", "shot.png"), "x");
    expect(snap.createSnapshot(env.s, seed.A.id, {}).file_count).toBe(1);
  });
});

describe("Web Preview", () => {
  it("reads Python's [::] address and treats Stop as a normal stop", async () => {
    const seed = withFolder();
    preview.updatePreviewConfig(env.s, seed.A.id, { command: "Write-Output 'Serving HTTP on :: port 8000 (http://[::]:8000/) ...'; Start-Sleep -Seconds 20" });
    preview.startPreview(env.s, seed.A.id);
    for (let i = 0; i < 100 && !preview.previewStatus(env.s, seed.A.id).url; i++) await new Promise((r) => setTimeout(r, 100));
    expect(preview.previewStatus(env.s, seed.A.id).url).toBe("http://127.0.0.1:8000/");
    preview.stopPreview(env.s, seed.A.id);
    for (let i = 0; i < 100 && preview.previewStatus(env.s, seed.A.id).running; i++) await new Promise((r) => setTimeout(r, 100));
    expect(preview.previewStatus(env.s, seed.A.id)).toMatchObject({ running: false, exit: 0, hint: null, stopped_by_user: true, url: "http://127.0.0.1:8000/" });
    // A new run shows no address until it prints its own, so the page loads only once the server is up.
    expect(preview.previewStatus(env.s, seed.A.id).url_found_at).not.toBeNull();
  }, 20_000);
});
