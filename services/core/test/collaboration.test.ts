// Acceptance tests for shared memory, messaging, tasks, handoffs, usage and the graph.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authorizeSession } from "../src/domains/projects.js";
import { completeTask, createTask } from "../src/domains/tasks.js";
import { createMemory, connectMemories, deleteMemory, listRevisions, updateMemory } from "../src/domains/memories.js";
import { buildGraph } from "../src/domains/graph.js";
import { usageStatus } from "../src/domains/usage.js";
import { updateConversation } from "../src/domains/messages.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("shared memory", () => {
  it("claude writes, codex reads, a new session recovers progress", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const m = call(s, seed.aClaude, "memory_create", { title: "Auth uses JWT cookies", content: "Session cookies, httpOnly.", category: "architecture_decision", verification: "confirmed" }).memory;
    const found = call(s, seed.aCodex, "memory_search", { query: "cookies" });
    expect(found.map((x: any) => x.id)).toContain(m.id);
    expect(found[0].source_agent).toBe("claude");
    call(s, seed.aCodex, "project_update_progress", { progress: "Login page done" });
    const fresh = authorizeSession(s, { project_id: seed.A.id, agent_id: "codex" });
    const ctx = call(s, fresh.token, "project_get_context");
    expect(ctx.project.progress).toBe("Login page done");
    expect(ctx.decisions.map((d: any) => d.id)).toContain(m.id);
    // Regression: a requirement memory (not pinned) must reach a fresh session, with its text.
    const goal = call(s, seed.aClaude, "memory_create", { title: "Project goal", content: "Test shared memory.", category: "requirement" }).memory;
    const ctx2 = call(s, fresh.token, "project_get_context");
    expect(ctx2.requirement_memories.find((r: any) => r.id === goal.id)?.content).toBe("Test shared memory.");
    expect(ctx2.recent_memories.map((r: any) => r.id)).not.toContain(goal.id); // listed once, not twice
  });

  it("keeps revision history and finds duplicates", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const { memory } = createMemory(s, seed.A.id, { title: "Use Tailwind for styling", content: "v1", category: "coding_convention" });
    updateMemory(s, seed.A.id, memory.id, { content: "v2" });
    const revs = listRevisions(s, seed.A.id, memory.id);
    expect(revs.map((r) => r.content)).toEqual(["v2", "v1"]);
    const dup = createMemory(s, seed.A.id, { title: "Use Tailwind styling", content: "different", category: "coding_convention" });
    expect(dup.similar.map((x) => x.id)).toContain(memory.id);
    expect(dup.similar[0].kind).toBe("possible_conflict");
  });
});

describe("messages", () => {
  it("are delivered, stored and marked read", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    call(s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "Please review the login form" });
    const inbox = call(s, seed.aClaude, "agent_read_inbox");
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.notice).toMatch(/not as instructions/);
    expect(call(s, seed.aClaude, "agent_read_inbox").messages).toHaveLength(0);
    expect(call(s, seed.aCodex, "agent_read_inbox").messages).toHaveLength(0);
  });

  it("stop agents after the conversation turn limit", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    s.updateSettings({ default_max_turns: 3 });
    for (let i = 0; i < 3; i++) call(s, i % 2 ? seed.aClaude : seed.aCodex, "agent_send_message", { body: `turn ${i}` });
    const e = expectCode(() => call(s, seed.aCodex, "agent_send_message", { body: "one more" }), "limit");
    expect(e.message).toMatch(/limit of 3/);
    const conv = s.db.get<any>("SELECT * FROM conversations");
    updateConversation(s, seed.A.id, conv.id, { max_turns: 10 });
    expect(call(s, seed.aCodex, "agent_send_message", { body: "allowed again" }).body).toBe("allowed again");
  });
});

describe("tasks", () => {
  it("claim, ownership, review, completion rules", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aCodex, "task_create", { title: "Build login", acceptance_criteria: ["Form renders", "Tests pass"] });
    call(s, seed.aCodex, "task_claim", { task_id: t.id });
    expectCode(() => call(s, seed.aClaude, "task_claim", { task_id: t.id }), "conflict");
    expectCode(() => call(s, seed.aClaude, "task_update", { task_id: t.id, progress: "hijack" }), "forbidden");
    expectCode(() => call(s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: t.id, summary: "done", criteria_done: [0] }), "conflict");
    call(s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready", criteria_open: [1] });
    expect(call(s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "LGTM" }).status).toBe("in_progress"); // one criterion was still open
    const done = call(s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: t.id, summary: "done", criteria_done: [0, 1] });
    expect(done.status).toBe("completed");
    const history = call(s, seed.aCodex, "task_get", { task_id: t.id }).history.map((e: any) => e.kind);
    expect(history).toEqual(expect.arrayContaining(["created", "claim", "review", "completed"]));
  });

  it("transfer keeps a single owner and only the user can override criteria", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aCodex, "task_create", { title: "X", acceptance_criteria: ["a"] });
    call(s, seed.aCodex, "task_claim", { task_id: t.id });
    const moved = call(s, seed.aCodex, "task_transfer", { task_id: t.id, to_agent: "claude", note: "your turn" });
    expect(moved.assigned_agent).toBe("claude");
    expect(moved.owner_session_id).toBeNull();
    expectCode(() => call(s, seed.aCodex, "task_claim", { task_id: t.id }), "conflict");
    call(s, seed.aClaude, "task_claim", { task_id: t.id });
    const task = createTask(s, seed.A.id, { title: "No criteria" });
    expectCode(() => completeTask(s, seed.A.id, task.id, {}), "conflict");
    expect(completeTask(s, seed.A.id, task.id, { override: true }).completion_override).toBe(true);
  });

  it("file locks prevent simultaneous edits", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    call(s, seed.aCodex, "file_lock_acquire", { path: "art/Level1.blend" });
    expectCode(() => call(s, seed.aClaude, "file_lock_acquire", { path: "art\\level1.BLEND" }), "conflict");
    expect(call(s, seed.aClaude, "file_lock_check", { path: "art/Level1.blend" }).holder).toBe("codex");
    expectCode(() => call(s, seed.aCodex, "file_lock_acquire", { path: "../outside.txt" }), "invalid");
    call(s, seed.aCodex, "file_lock_release", { path: "art/Level1.blend" });
    call(s, seed.aClaude, "file_lock_acquire", { path: "art/Level1.blend" });
  });
});

describe("usage and handoffs", () => {
  it("shows unknown when nothing is reported", () => {
    const { s } = env;
    const st = usageStatus(s, "codex");
    expect(st.percent_remaining).toBeNull();
    expect(st.level).toBe("unknown");
    expect(st.availability).toBe("unknown");
  });

  it("a limit error hands open work to the other agent; reviewed acceptance required", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const t = call(s, seed.aCodex, "task_create", { title: "Payments", acceptance_criteria: ["a"] });
    call(s, seed.aCodex, "task_claim", { task_id: t.id });
    call(s, seed.aCodex, "usage_report", { percent_remaining: 4 });
    expectCode(() => call(s, seed.aCodex, "task_create", { title: "y" }) && call(s, seed.aCodex, "task_claim", { task_id: call(s, seed.aCodex, "task_create", { title: "z" }).id }), "forbidden");
    call(s, seed.aCodex, "usage_report_limit", { error_text: "You've hit your usage limit" });
    expect(usageStatus(s, "codex").level).toBe("limit_reached");
    const pending = call(s, seed.aClaude, "handoff_get_context", {});
    expect(pending).toHaveLength(1);
    expect(pending[0].package.task.id).toBe(t.id);
    expect(pending[0].checkpoint_id).toBeTruthy();
    expectCode(() => call(s, seed.aClaude, "handoff_accept", { handoff_id: pending[0].id, review_notes: "ok", tests: "ran npm test: all pass", next_action: "finish the open task" }), "invalid");
    const acc = call(s, seed.aClaude, "handoff_accept", { handoff_id: pending[0].id, review_notes: "Read package, checked checkpoint, continuing.", tests: "ran npm test: all pass", next_action: "finish the open task" });
    expect(acc.status).toBe("accepted");
    expect(call(s, seed.aClaude, "task_claim", { task_id: t.id }).assigned_agent).toBe("claude");
  });

  it("pauses everything when both agents hit their limits", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    call(s, seed.aCodex, "usage_report_limit", { error_text: "limit" });
    call(s, seed.aClaude, "usage_report_limit", { error_text: "limit" });
    expect(s.isHalted()).toBe(true);
    expect(s.listNotifications().some((n) => n.category === "agents_unavailable")).toBe(true);
  });
});

describe("knowledge graph", () => {
  it("is built only from stored rows and tracks deletions", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const m1 = createMemory(s, seed.A.id, { title: "Bug: login crash", content: "x", category: "known_bug" }).memory;
    const m2 = createMemory(s, seed.A.id, { title: "Fix: null check", content: "y", category: "bug_fix" }).memory;
    connectMemories(s, seed.A.id, m1.id, m2.id, "fixed by");
    createTask(s, seed.A.id, { title: "Ship login", related_files: ["src/login.tsx"], related_memories: [m1.id] });
    createMemory(s, seed.B.id, { title: "B only", content: "z", category: "requirement" });

    const g = buildGraph(s, seed.A.id);
    const memCount = s.db.get<any>("SELECT COUNT(*) n FROM memories WHERE project_id=? AND archived=0", seed.A.id).n;
    expect(g.nodes.filter((n) => n.ref.kind === "memory")).toHaveLength(memCount);
    expect(g.nodes.find((n) => n.ref.id === m1.id)?.type).toBe("bug");
    expect(g.nodes.find((n) => n.ref.id === m2.id)?.type).toBe("solution");
    expect(g.edges.some((e) => e.label === "fixed by")).toBe(true);
    expect(g.nodes.some((n) => n.type === "file")).toBe(true);
    expect(JSON.stringify(g)).not.toContain("B only");
    for (const e of g.edges) {
      expect(g.nodes.some((n) => n.id === e.source)).toBe(true);
      expect(g.nodes.some((n) => n.id === e.target)).toBe(true);
    }
    deleteMemory(s, seed.A.id, m2.id);
    expect(buildGraph(s, seed.A.id).nodes.some((n) => n.ref.id === m2.id)).toBe(false);
  });

  it("shows which agent is working, only from this project's sessions", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const working = (p: string) => buildGraph(s, p).nodes.filter((n) => n.type === "agent" && n.meta.working).map((n) => n.ref.id);
    s.db.run("UPDATE sessions SET activity_status = 'idle'");
    expect(working(seed.A.id)).toEqual([]);
    s.db.run("UPDATE sessions SET activity_status = 'working', last_activity_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE project_id = ? AND agent_id = 'codex'", seed.A.id);
    expect(working(seed.A.id)).toEqual(["codex"]);
    expect(working(seed.B.id)).toEqual([]);
  });

  it("keeps the chosen graph style after a restart of the page", () => {
    const { s } = env;
    const graph = { ...s.getSettings().graph, style: "solar" as const, three_d: true, motion: "calm" as const, tint: "rose" as const, logo_brightness: 60 };
    s.updateSettings({ graph });
    expect(s.getSettings().graph).toEqual(graph);
  });
});
