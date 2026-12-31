// Phase 4: handoff validation and stages, Agent Monitor states and Clear, locked-file warnings.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { clearSessionActivity, getSession, sessionState, updateProject } from "../src/domains/projects.js";
import { getHandoff } from "../src/domains/handoffs.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

function withFolder() {
  const seed = seedTwoProjects(env.s);
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  fs.writeFileSync(path.join(folder, "app.py"), "print('hi')\n");
  updateProject(env.s, seed.A.id, { root_path: folder });
  return seed;
}

describe("handoff validation", () => {
  it("needs tests and a next action, records missing files, tells the sender, and tracks every stage", () => {
    const seed = withFolder();
    const t = call(env.s, seed.aClaude, "task_create", { title: "Build app", assigned_agent: "claude", acceptance_criteria: ["runs"] });
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    const h = call(env.s, seed.aClaude, "handoff_create", { task_id: t.id, reason: "out of usage", modified_files: ["app.py", "gone.py"], next_steps: ["Finish app.py"] });
    expect(h.package.recommended_next_action).toBe("Finish app.py");
    expect(h.stages.map((x: any) => x.done)).toEqual([true, true, true, false, false, false]);

    expectCode(() => call(env.s, seed.aCodex, "handoff_accept", { handoff_id: h.id, review_notes: "Read the package", tests: "", next_action: "finish it" }), "invalid");
    const acc = call(env.s, seed.aCodex, "handoff_accept", {
      handoff_id: h.id,
      review_notes: "Read the package and app.py",
      files_checked: ["app.py"],
      tests: "python app.py prints hi",
      next_action: "Finish my own tasks, then app.py",
      concerns: ["Where is gone.py?"],
    });
    expect(acc.validation.missing_files).toEqual(["gone.py"]);
    expect(acc.stages.slice(3, 5).every((x: any) => x.done)).toBe(true);
    expect(acc.stages[5].done).toBe(false);
    const note = env.s.db.get<any>("SELECT * FROM messages WHERE recipient = 'claude' AND body LIKE '%gone.py%'");
    expect(note.body).toMatch(/Where is gone.py\?/);
    expect(JSON.parse(note.metadata).no_wake).toBe(true);

    // Work resumes once the receiver starts on it.
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    expect(getHandoff(env.s, seed.A.id, h.id).stages[5].done).toBe(true);
  });
});

describe("Agent Monitor states", () => {
  const sess = (status: string, minsAgo: number | null) => ({ activity_status: status, last_activity_at: minsAgo === null ? null : new Date(Date.now() - minsAgo * 60_000).toISOString(), connected_at: null });
  const ev = { running: false, usageLimited: false, awaitingReview: false };
  it("works out the real state from evidence", () => {
    expect(sessionState(sess("working", 2), ev).state).toBe("active");
    expect(sessionState(sess("working", 40), ev).state).toBe("stale");
    expect(sessionState(sess("idle", 40), ev).state).toBe("idle");
    expect(sessionState(sess("idle", null), ev).state).toBe("disconnected");
    expect(sessionState(sess("idle", 3000), ev).state).toBe("disconnected");
    expect(sessionState(sess("working", 40), { ...ev, running: true }).state).toBe("running");
    expect(sessionState(sess("idle", 1), { ...ev, usageLimited: true }).state).toBe("usage_limited");
    expect(sessionState(sess("idle", 1), { ...ev, awaitingReview: true }).state).toBe("awaiting_review");
  });

  it("Clear forgets leftover status, files and old blockers, and only the user can do it", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "agent_report_activity", { status: "working", activity: "editing", files: ["a.py"] });
    call(env.s, seed.aClaude, "agent_report_blocker", { description: "tests won't run" });
    clearSessionActivity(env.s, seed.aClaudeId);
    const s2 = getSession(env.s, seed.aClaudeId);
    expect([s2.activity_status, s2.current_activity, s2.files_in_progress]).toEqual(["idle", null, []]);
    expect(s2.blockers_cleared_at).toBeTruthy();
    expectCode(() => clearSessionActivity(env.s, seed.aClaudeId, { actor: "codex", sessionId: null }), "forbidden");
  });
});

describe("locked-file change warning", () => {
  it("warns the user, the lock holder and the caller when an agent touches the other's locked file", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "file_lock_acquire", { path: "src/app.py", reason: "refactoring" });
    const out = call(env.s, seed.aCodex, "agent_report_activity", { status: "working", activity: "fixing", files: ["src/app.py", "src/other.py"] });
    expect(out.lock_warnings).toEqual(["src/app.py is locked by claude (refactoring), but codex says it's working on it."]);
    expect(env.s.db.get<any>("SELECT title FROM notifications WHERE title LIKE 'Locked file touched%'").title).toBe("Locked file touched: src/app.py");
    expect(env.s.db.get<any>("SELECT recipient FROM messages WHERE json_extract(metadata, '$.lock_warning') = 'src/app.py'").recipient).toBe("claude");
    // The holder touching its own locked file is fine.
    const own = call(env.s, seed.aClaude, "agent_report_activity", { status: "working", files: ["src/app.py"] });
    expect(own?.lock_warnings).toBeUndefined();
  });
});

describe("task detail panel data", () => {
  it("gathers the task's discussion, linked memories, matching test results and reviewer", async () => {
    const { ADMIN } = await import("../src/adminApi.js");
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Parser module", assigned_agent: "codex", acceptance_criteria: ["parses"], related_files: ["src/parser.py"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "memory_create", { title: "Test: src/parser.py", content: "python src/parser.py --test passed", category: "testing_result" });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready" });
    const d = ADMIN["tasks.detail"](env.s, { project_id: seed.A.id, id: t.id }) as any;
    expect(d.tests.map((m: any) => m.title)).toEqual(["Test: src/parser.py"]);
    expect(d.messages.map((m: any) => m.kind)).toContain("review_request");
    expect(d.reviewer).toBe("claude");
  });
});

describe("handoff package lists reviews that are waiting", () => {
  it("uses the real under_review status", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Waiting one", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready" });
    const h = call(env.s, seed.aCodex, "handoff_create", { reason: "out of usage" });
    expect(h.package.required_reviews).toEqual([{ id: t.id, title: "Waiting one", reviewer: "claude" }]);
  });
});

describe("Overview mission control data", () => {
  it("lists what needs attention, what's next and one card per agent", async () => {
    const { ADMIN } = await import("../src/adminApi.js");
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Needs review", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready" });
    call(env.s, seed.aClaude, "task_create", { title: "Next thing", assigned_agent: "claude", acceptance_criteria: ["y"] });
    const o = ADMIN["overview.get"](env.s, { project_id: seed.A.id }) as any;
    expect(o.attention.map((a: any) => a.title)).toContain("Review waiting: Needs review");
    expect(o.next_up.map((x: any) => x.title)).toContain("Next thing");
    expect(o.agents.map((a: any) => a.agent)).toEqual(["codex", "claude"]);
  });
});
