// Regression tests for issues found while two agents worked together.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConversation, sendMessage, updateConversation } from "../src/domains/messages.js";
import { recordUsage, usageStatus } from "../src/domains/usage.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("agent replies stay in the thread they were asked in", () => {
  it("a reply without conversation_id goes to the conversation of the latest message to that agent", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const conv = createConversation(s, seed.A.id, { title: "Long job" });
    sendMessage(s, seed.A.id, { conversation_id: conv.id, recipient: "claude", kind: "task_assignment", body: "do the thing" });
    const reply = call(s, seed.aClaude, "agent_send_message", { recipient: "user", body: "done" });
    expect(reply.conversation_id).toBe(conv.id);
    expect(s.db.get<any>("SELECT COUNT(*) n FROM conversations WHERE title = 'General'").n).toBe(0); // no stray General
  });

  it("falls back to General when there's nothing to reply to, or the thread is closed", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const conv = createConversation(s, seed.A.id, { title: "Old" });
    sendMessage(s, seed.A.id, { conversation_id: conv.id, recipient: "claude", body: "hi" });
    updateConversation(s, seed.A.id, conv.id, { status: "closed" });
    const reply = call(s, seed.aClaude, "agent_send_message", { recipient: "user", body: "hello" });
    expect(s.db.get<any>("SELECT title FROM conversations WHERE id = ?", reply.conversation_id).title).toBe("General");
  });
});

describe("reviews move the task on", () => {
  it("approved and changes-requested both take a task out of Under review", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    for (const verdict of ["approved", "changes_requested"] as const) {
      const t = call(s, seed.aCodex, "task_create", { title: `T ${verdict}`, acceptance_criteria: ["a"] });
      const c = call(s, seed.aCodex, "task_claim", { task_id: t.id });
      const lessons = [...c.lessons.checklist, ...c.lessons.examples].map((l: any) => ({ lesson_id: l.id, helped: false }));
      expect(call(s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready", lessons }).task.status).toBe("under_review");
      expect(call(s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict, notes: "ok", ...(verdict === "changes_requested" ? { findings: [{ severity: "minor", title: "needs a fix" }] } : {}) }).status).toBe(verdict === "approved" ? "completed" : "in_progress");
    }
  });
});

describe("agents can set milestones and dates", () => {
  it("task_create and task_update accept milestone, start_date and target_date", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aClaude, "task_create", { title: "Roadmap item", milestone: "Batch 2", start_date: "2026-12-01", target_date: "2026-12-05" });
    expect([t.milestone, t.start_date, t.target_date]).toEqual(["Batch 2", "2026-12-01", "2026-12-05"]);
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    expect(call(s, seed.aClaude, "task_update", { task_id: t.id, milestone: "Batch 3" }).milestone).toBe("Batch 3");
    expect(() => call(s, seed.aClaude, "task_create", { title: "x", target_date: "next week" })).toThrow(/YYYY-MM-DD/);
  });
});

describe("handoff packages only list bugs that are still open", () => {
  it("a bug linked to a fix (or marked outdated) is left out", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    call(s, seed.aClaude, "memory_search", { query: "x" });
    const fixed = call(s, seed.aClaude, "memory_create", { title: "Bug: stopwatch double read", content: "x", category: "known_bug" }).memory;
    const fix = call(s, seed.aClaude, "memory_create", { title: "Fix: read clock once", content: "y", category: "bug_fix" }).memory;
    call(s, seed.aClaude, "memory_connect", { from_id: fixed.id, to_id: fix.id, relation: "fixed by" });
    const old = call(s, seed.aClaude, "memory_create", { title: "Bug: old thing", content: "z", category: "known_bug" }).memory;
    call(s, seed.aClaude, "memory_update", { memory_id: old.id, verification: "outdated" });
    const open = call(s, seed.aClaude, "memory_create", { title: "Bug: still broken", content: "w", category: "known_bug" }).memory;
    const h = call(s, seed.aClaude, "handoff_create", { reason: "test" });
    expect(h.package.known_bugs.map((b: any) => b.id)).toEqual([open.id]);
  });
});

describe("Batch 3 follow-ups", () => {
  it("agents can edit a task's title and description before completing it", () => {
    const { s } = env;
    const seed = seedTwoProjects(env.s);
    const t = call(s, seed.aClaude, "task_create", { title: "vault.py", description: "old" });
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    const u = call(s, seed.aClaude, "task_update", { task_id: t.id, title: "15. vault.py", description: "Uses key FAKE-sk-abc123" });
    expect([u.title, u.description]).toEqual(["15. vault.py", "Uses key FAKE-sk-abc123"]);
  });

  it("searches with symbols (or in quotes) match the exact text, capitals included", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    call(s, seed.aClaude, "memory_search", { query: "x" });
    const hit = call(s, seed.aClaude, "memory_create", { title: "Fake keys", content: "key FAKE-sk-123 and test_pk_9", category: "documentation" }).memory;
    call(s, seed.aClaude, "memory_create", { title: "Unrelated", content: "fake news about sk teams", category: "documentation" });
    call(s, seed.aClaude, "memory_create", { title: "Lower", content: "fake-sk-123 in lower case", category: "documentation" });
    expect(call(s, seed.aClaude, "memory_search", { query: "FAKE-" }).map((m: any) => m.id)).toEqual([hit.id]);
    expect(call(s, seed.aClaude, "memory_search", { query: "test_pk" })[0].snippet).toContain("[test_pk]");
    expect(call(s, seed.aClaude, "memory_search", { query: '"FAKE-sk-123"' })).toHaveLength(1);
    expect(call(s, seed.aClaude, "memory_search", { query: "fake" }).length).toBe(3); // plain words stay loose
  });

  it("links made while creating a memory can be named", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    call(s, seed.aClaude, "memory_search", { query: "x" });
    const bug = call(s, seed.aClaude, "memory_create", { title: "Bug in the login form", content: "x", category: "known_bug" }).memory;
    const plan = call(s, seed.aClaude, "memory_create", { title: "Plan for the login form", content: "y", category: "architecture_decision" }).memory;
    const fix = call(s, seed.aClaude, "memory_create", { title: "Fix for the login form", content: "z", category: "bug_fix", related_ids: [{ id: bug.id, relation: "fixes" }, plan.id], relation: "part of" }).memory;
    const rel = call(s, seed.aClaude, "memory_get_related", { memory_id: fix.id }).map((m: any) => [m.id, m.relation]);
    expect(rel).toEqual(expect.arrayContaining([[bug.id, "fixes"], [plan.id, "part of"]]));
  });

  it("file locks show the original capitals but still match regardless of case", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    expect(call(s, seed.aClaude, "file_lock_acquire", { path: "batch3/README.md" }).path).toBe("batch3/README.md");
    expect(call(s, seed.aCodex, "file_lock_check", { path: "BATCH3/readme.MD" })).toMatchObject({ locked: true, holder: "claude", path: "batch3/README.md" });
    expect(() => call(s, seed.aCodex, "file_lock_acquire", { path: "batch3/readme.md" })).toThrow(/batch3\/README\.md is locked/);
  });

  it("tasks carry their latest review result", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aCodex, "task_create", { title: "R", acceptance_criteria: ["a"] });
    call(s, seed.aCodex, "task_claim", { task_id: t.id });
    expect(call(s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "x" }).task.last_review.verdict).toBe("requested");
    const done = call(s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "ok" });
    expect(done.last_review).toMatchObject({ verdict: "approved", by: "claude" });
  });
});

describe("joint-test findings (Codex)", () => {
  it("completing one task only releases that task's file locks", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const files = ["src/reports/export_txt.py", "src/reports/export_csv.py", "src/reports/history.py"];
    const tasks = files.map((f) => call(s, seed.aCodex, "task_create", { title: f, related_files: [f], acceptance_criteria: ["done"] }));
    tasks.forEach((t, i) => {
      call(s, seed.aCodex, "task_claim", { task_id: t.id });
      call(s, seed.aCodex, "file_lock_acquire", { path: files[i] });
    });
    call(s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: tasks[0].id, summary: "x", criteria_done: [0] });
    expect(call(s, seed.aClaude, "file_lock_check", { path: files[0] }).locked).toBe(false);
    // The other two are still Codex's: Claude can't grab them, and Codex can still release them.
    expect(() => call(s, seed.aClaude, "file_lock_acquire", { path: files[1] })).toThrow(/locked by codex/);
    expect(call(s, seed.aCodex, "file_lock_release", { path: files[1] })).toEqual({ ok: true }); // still held, really released
    expect(call(s, seed.aCodex, "file_lock_release", { path: files[2] })).toEqual({ ok: true });
  });

  it("changes requested on an already-completed task reopens it for its agent", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aClaude, "task_create", { title: "runner.py", acceptance_criteria: ["a"] });
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    call(s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "x" });
    call(s, seed.aClaude, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: t.id, summary: "done early", criteria_done: [0] }); // finished before the review
    const r = call(s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "relative paths break", findings: [{ severity: "minor", title: "needs a fix" }] });
    expect([r.status, r.completed_at, r.last_review.verdict]).toEqual(["in_progress", null, "changes_requested"]);
    expect(call(s, seed.aClaude, "task_claim", { task_id: t.id }).owner_session_id).toBe(seed.aClaudeId);
    expect(() => call(s, seed.aCodex, "task_claim", { task_id: t.id })).toThrow(); // still Claude's task
  });
});

describe("agents stay in their conversation (joint-test drift)", () => {
  it("a system handoff notice doesn't pull the other agent's replies into General", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const joint = createConversation(s, seed.A.id, { title: "Shared Work" });
    sendMessage(s, seed.A.id, { conversation_id: joint.id, kind: "task_assignment", body: "both of you: build it" }); // to everyone
    call(s, seed.aClaude, "agent_send_message", { recipient: "codex", body: "core ready" });
    call(s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "features ready" });
    const h = call(s, seed.aCodex, "handoff_create", { reason: "my part is done" });
    const notice = s.db.get<any>("SELECT conversation_id FROM messages WHERE sender = 'system' AND metadata LIKE ?", `%${h.id}%`);
    expect(notice.conversation_id).toBe(joint.id); // notice goes where codex is working
    // Claude's review tools and replies stay in Shared Work.
    const t = call(s, seed.aCodex, "task_create", { title: "report", acceptance_criteria: ["a"] });
    call(s, seed.aCodex, "task_claim", { task_id: t.id });
    call(s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "please review" });
    call(s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "ok" });
    const reply = call(s, seed.aClaude, "agent_send_message", { recipient: "user", body: "final summary" });
    expect(reply.conversation_id).toBe(joint.id);
    expect(s.db.get<any>("SELECT COUNT(*) n FROM conversations WHERE title = 'General'").n).toBe(0);
  });

  it("an agent moves to a new conversation when the user writes to it there", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const a = createConversation(s, seed.A.id, { title: "A" });
    const b = createConversation(s, seed.A.id, { title: "B" });
    sendMessage(s, seed.A.id, { conversation_id: a.id, recipient: "claude", body: "start in A" });
    expect(call(s, seed.aClaude, "agent_send_message", { recipient: "user", body: "ok" }).conversation_id).toBe(a.id);
    sendMessage(s, seed.A.id, { conversation_id: b.id, recipient: "claude", body: "now B" });
    expect(call(s, seed.aClaude, "agent_send_message", { recipient: "user", body: "ok" }).conversation_id).toBe(b.id);
  });

  it("releasing a lock that's already free isn't an error", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    expect(call(s, seed.aClaude, "file_lock_release", { path: "src/reports/charts.py" })).toMatchObject({ ok: true, note: expect.stringMatching(/Already released/) });
    call(s, seed.aCodex, "file_lock_acquire", { path: "x.py" });
    expect(() => call(s, seed.aClaude, "file_lock_release", { path: "x.py" })).toThrow(/locked by codex/);
  });
});

describe("shared work, round 2", () => {
  it("replies follow the conversation where the user last wrote, even if earlier agent messages were misplaced", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const general = createConversation(s, seed.A.id, { title: "General" });
    const joint = createConversation(s, seed.A.id, { title: "Shared Work" });
    sendMessage(s, seed.A.id, { conversation_id: joint.id, kind: "task_assignment", body: "both: build it" });
    // A stray message from Claude to Codex in General (like the pre-fix ones).
    call(s, seed.aClaude, "agent_send_message", { recipient: "codex", body: "please review", conversation_id: general.id });
    // Codex's review result (no conversation_id) must still land in Shared Work.
    const t = call(s, seed.aClaude, "task_create", { title: "runner", acceptance_criteria: ["a"] });
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    call(s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "ok" });
    const last = s.db.get<any>("SELECT conversation_id FROM messages WHERE sender = 'codex' ORDER BY rowid DESC LIMIT 1");
    expect(last.conversation_id).toBe(joint.id);
  });

  it("an approved review completes the task when every criterion is already ticked", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aClaude, "task_create", { title: "runner", acceptance_criteria: ["a", "b"], related_files: ["r.py"] });
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    call(s, seed.aClaude, "file_lock_acquire", { path: "r.py" });
    call(s, seed.aClaude, "task_update", { task_id: t.id, acceptance_criteria: [{ text: "a", done: true }, { text: "b", done: true }] });
    call(s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "ready" });
    const r = call(s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "lgtm" });
    expect(r.status).toBe("completed");
    expect(call(s, seed.aCodex, "file_lock_check", { path: "r.py" }).locked).toBe(false);
    // Not all ticked → stays in progress for the author to finish.
    const u = call(s, seed.aClaude, "task_create", { title: "other", acceptance_criteria: ["a"] });
    call(s, seed.aClaude, "task_claim", { task_id: u.id });
    expect(call(s, seed.aCodex, "agent_submit_review", { task_id: u.id, verdict: "approved", notes: "ok" }).status).toBe("in_progress");
  });
});

describe("reopening completed tasks", () => {
  it("the user can move a completed task back to In progress, and its agent can claim it again", async () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const { ADMIN } = await import("../src/adminApi.js");
    const t = call(s, seed.aClaude, "task_create", { title: "runner.py", acceptance_criteria: ["a"] });
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    call(s, seed.aClaude, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: t.id, summary: "x", criteria_done: [0] });
    const r: any = ADMIN["tasks.update"](s, { project_id: seed.A.id, id: t.id, patch: { status: "in_progress" } });
    expect([r.status, r.completed_at]).toEqual(["in_progress", null]);
    expect(call(s, seed.aClaude, "task_claim", { task_id: t.id }).status).toBe("in_progress");
    expect(call(s, seed.aClaude, "task_get", { task_id: t.id }).history.map((e: any) => e.kind)).toContain("reopened");
  });
});

describe("5-hour and weekly usage limits", () => {
  it("tracks both and warns on whichever is lower", () => {
    const { s } = env;
    // A reset time in the future (a fixed date eventually passes and makes the reading stale).
    const weeklyReset = new Date(Date.now() + 3 * 86_400_000).toISOString();
    recordUsage(s, { agent_id: "claude", source: "manual", percent_remaining: 100, weekly_percent_remaining: 73, weekly_reset_at: weeklyReset });
    let u = usageStatus(s, "claude");
    expect([u.session_percent_remaining, u.weekly_percent_remaining, u.percent_remaining, u.tightest]).toEqual([100, 73, 73, "weekly"]);
    expect(u.weekly_reset_at).toBe(weeklyReset);
    recordUsage(s, { agent_id: "claude", source: "manual", percent_remaining: 8, weekly_percent_remaining: 73 });
    u = usageStatus(s, "claude");
    expect([u.percent_remaining, u.tightest, u.level]).toEqual([8, "5-hour", "prepare_handoff"]);
    expect(s.listNotifications().some((n) => /5-hour limit left/.test(n.title))).toBe(true);
  });

  it("agents can report both windows", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const st = call(s, seed.aClaude, "usage_report", { percent_remaining: 90, weekly_percent_remaining: 40 });
    expect([st.percent_remaining, st.tightest]).toEqual([40, "weekly"]);
  });
});
