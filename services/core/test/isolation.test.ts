// Acceptance tests for strict memory isolation and for what the MCP tools enforce.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import { TOOLS, toolList } from "../src/agentApi.js";
import { revokeSession, authorizeSession } from "../src/domains/projects.js";
import { createMemory } from "../src/domains/memories.js";
import { createTask } from "../src/domains/tasks.js";
import { sendMessage } from "../src/domains/messages.js";
import { saveCheckpoint } from "../src/domains/handoffs.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("unauthorized sessions", () => {
  it("every tool rejects a missing, random or revoked token", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    revokeSession(s, seed.aCodexId);
    const names = Object.keys(TOOLS);
    expect(names.length).toBeGreaterThan(30);
    for (const name of names) {
      expectCode(() => call(s, null, name, {}), "unauthorized");
      expectCode(() => call(s, "bts_" + "x".repeat(43), name, {}), "unauthorized");
      expectCode(() => call(s, seed.aCodex, name, {}), "unauthorized");
    }
  });

  it("revocation takes effect on the very next call", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    expect(call(s, seed.aClaude, "session_whoami").project.id).toBe(seed.A.id);
    revokeSession(s, seed.aClaudeId);
    expectCode(() => call(s, seed.aClaude, "session_whoami"), "unauthorized");
    expectCode(() => call(s, seed.aClaude, "memory_search", { query: "x" }), "unauthorized");
  });

  it("archiving a project cuts off its sessions", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    s.db.run("UPDATE projects SET status='archived' WHERE id=?", seed.A.id);
    expectCode(() => call(s, seed.aCodex, "session_whoami"), "unauthorized");
  });

  it("only the token hash is stored", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const rows = s.db.all<any>("SELECT token_hash FROM sessions");
    for (const r of rows) expect(r.token_hash).not.toContain("bts_");
    const dump = fs.readFileSync(`${env.dir}/studio.sqlite`).toString("latin1");
    expect(dump.includes(seed.aCodex)).toBe(false);
  });
});

describe("project isolation", () => {
  it("project ids cannot be supplied as tool arguments", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    for (const t of toolList()) {
      const props = Object.keys((t.inputSchema as any).properties ?? {});
      expect(props).not.toContain("project_id");
      expect(props).not.toContain("session_id");
    }
    expectCode(() => call(s, seed.aCodex, "memory_search", { query: "x", project_id: seed.B.id }), "invalid");
    expectCode(() => call(s, seed.aCodex, "session_whoami", { project_id: seed.B.id }), "invalid");
  });

  it("a session in A cannot read, change or link anything from B", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const bMem = createMemory(s, seed.B.id, { title: "Zebra secret plan", content: "only-in-project-b quasar", category: "requirement" }).memory;
    const aMem = createMemory(s, seed.A.id, { title: "A memory", content: "hello", category: "requirement" }).memory;
    const bTask = createTask(s, seed.B.id, { title: "B task", acceptance_criteria: ["x"] });
    const bMsg = sendMessage(s, seed.B.id, { body: "hello B" });
    const bCp = saveCheckpoint(s, seed.B.id, { summary: "B checkpoint" });

    const t = seed.aCodex;
    // Search returns nothing from B.
    expect(call(s, t, "memory_search", { query: "quasar" })).toHaveLength(0);
    expect(call(s, t, "memory_search", { query: "zebra" })).toHaveLength(0);
    // Direct ids from B are "not found" (not "forbidden"), so existence does not leak.
    expectCode(() => call(s, t, "memory_get", { memory_id: bMem.id }), "not_found");
    expectCode(() => call(s, t, "memory_update", { memory_id: bMem.id, title: "pwned" }), "not_found");
    expectCode(() => call(s, t, "memory_archive", { memory_id: bMem.id }), "not_found");
    expectCode(() => call(s, t, "memory_get_related", { memory_id: bMem.id }), "not_found");
    expectCode(() => call(s, t, "memory_connect", { from_id: aMem.id, to_id: bMem.id }), "not_found");
    expectCode(() => call(s, t, "memory_create", { title: "x", content: "y", category: "requirement", related_ids: [bMem.id] }), "not_found");
    expectCode(() => call(s, t, "task_get", { task_id: bTask.id }), "not_found");
    expectCode(() => call(s, t, "task_claim", { task_id: bTask.id }), "not_found");
    expectCode(() => call(s, t, "task_update", { task_id: bTask.id, progress: "x" }), "not_found");
    expectCode(() => call(s, t, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: bTask.id, summary: "x" }), "not_found");
    expectCode(() => call(s, t, "task_transfer", { task_id: bTask.id, to_agent: "claude", note: "x" }), "not_found");
    expectCode(() => call(s, t, "task_create", { title: "x", depends_on: [bTask.id] }), "not_found");
    expectCode(() => call(s, t, "agent_send_message", { body: "x", conversation_id: bMsg.conversation_id }), "not_found");
    expectCode(() => call(s, t, "agent_send_message", { body: "x", task_id: bTask.id }), "not_found");
    expectCode(() => call(s, t, "agent_report_activity", { status: "working", task_id: bTask.id }), "not_found");
    expectCode(() => call(s, t, "checkpoint_save", { summary: "x", task_id: bTask.id }), "not_found");
    expectCode(() => call(s, t, "handoff_create", { reason: "x", task_id: bTask.id }), "not_found");

    // Inbox, queue, context, status contain only A.
    expect(call(s, t, "agent_read_inbox", { unread_only: false }).messages).toHaveLength(0);
    expect(call(s, t, "task_get_queue")).toHaveLength(0);
    const ctx = call(s, t, "project_get_context");
    expect(ctx.project.id).toBe(seed.A.id);
    expect(JSON.stringify(ctx)).not.toContain(seed.B.id);
    expect(JSON.stringify(ctx)).not.toContain(bCp.id);
    const status = call(s, t, "agent_get_status");
    expect(status.every((x: any) => x.id !== seed.bClaudeId)).toBe(true);

    // B is untouched.
    expect(s.db.get<any>("SELECT title FROM memories WHERE id=?", bMem.id).title).toBe("Zebra secret plan");
  });

  it("the database itself rejects cross-project links", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const a = createMemory(s, seed.A.id, { title: "a", content: "a", category: "requirement" }).memory;
    const b = createMemory(s, seed.B.id, { title: "b", content: "b", category: "requirement" }).memory;
    expect(() => s.db.run("INSERT INTO memory_relations (id, project_id, from_id, to_id, relation, created_at) VALUES ('r1', ?, ?, ?, 'x', 'now')", seed.A.id, a.id, b.id)).toThrow(/cross-project/);
    const ta = createTask(s, seed.A.id, { title: "a" });
    const tb = createTask(s, seed.B.id, { title: "b" });
    expect(() => s.db.run("INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)", ta.id, tb.id)).toThrow(/cross-project/);
  });

  it("each memory records its originating session, agent and project", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const r = call(s, seed.aClaude, "memory_create", { title: "Use SQLite", content: "Decided.", category: "architecture_decision", verification: "confirmed" });
    expect(r.memory.project_id).toBe(seed.A.id);
    expect(r.memory.source_agent).toBe("claude");
    expect(r.memory.source_session_id).toBe(seed.aClaudeId);
    expect(r.memory.review_status).toBe("pending_review");
  });

  it("permissions are enforced per session", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const ro = authorizeSession(s, { project_id: seed.A.id, agent_id: "codex", permissions: ["memory.read"] });
    expect(call(s, ro.token, "memory_search", { query: "x" })).toEqual([]);
    expectCode(() => call(s, ro.token, "memory_create", { title: "x", content: "y", category: "requirement" }), "forbidden");
    expectCode(() => call(s, ro.token, "task_create", { title: "x" }), "forbidden");
    expectCode(() => call(s, ro.token, "agent_send_message", { body: "x" }), "forbidden");
  });
});

describe("secrets and safety", () => {
  it("by default (blocker off) test passwords can be saved", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    expect(s.getSettings().block_secrets).toBe(false);
    const r = call(s, seed.aCodex, "memory_create", { title: "Test login", content: "password: hunter2hunter2", category: "documentation" });
    expect(r.memory.content).toContain("hunter2");
  });

  it("with the blocker switched on, credentials are rejected from memory and messages", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    s.updateSettings({ block_secrets: true });
    expectCode(() => call(s, seed.aCodex, "memory_create", { title: "key", content: "OPENAI key sk-proj-abcdefghijklmnopqrstuvwxyz123456", category: "documentation" }), "invalid");
    expectCode(() => call(s, seed.aCodex, "memory_create", { title: "db", content: "password: hunter2hunter2", category: "documentation" }), "invalid");
    expectCode(() => call(s, seed.aCodex, "agent_send_message", { body: "use ghp_abcdefghijklmnopqrstuvwxyz0123456789" }), "invalid");
  });

  it("emergency stop blocks every agent call until resumed", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    s.updateSettings({ halted: true });
    expectCode(() => call(s, seed.aCodex, "session_whoami"), "halted");
    s.updateSettings({ halted: false });
    expect(call(s, seed.aCodex, "session_whoami").agent).toBe("codex");
  });

  it("agents cannot approve memories, delete, or override completion", () => {
    const { s } = env;
    const seed = seedTwoProjects(s);
    const m = call(s, seed.aCodex, "memory_create", { title: "t", content: "c", category: "progress" }).memory;
    expectCode(() => call(s, seed.aCodex, "memory_update", { memory_id: m.id, review_status: "approved" }), "invalid");
    expect(TOOLS).not.toHaveProperty("memory_delete");
    expect(TOOLS).not.toHaveProperty("task_delete");
  });
});
