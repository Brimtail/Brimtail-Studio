import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { buildGraph } from "../src/domains/graph.js";
import { sendMessage } from "../src/domains/messages.js";
import { createMemory } from "../src/domains/memories.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("deleting chats", () => {
  it("the user can delete a message or a whole conversation; agents can't", () => {
    const seed = seedTwoProjects(env.s);
    const m1 = sendMessage(env.s, seed.A.id, { body: "one" });
    const m2 = sendMessage(env.s, seed.A.id, { body: "two" });
    ADMIN["messages.delete"](env.s, { project_id: seed.A.id, id: m1.id });
    expect(env.s.db.get("SELECT 1 FROM messages WHERE id = ?", m1.id)).toBeUndefined();
    expect(env.s.db.get("SELECT 1 FROM messages WHERE id = ?", m2.id)).toBeTruthy();
    // Another project's id is "not found", never deleted.
    expectCode(() => ADMIN["messages.delete"](env.s, { project_id: seed.B.id, id: m2.id }), "not_found");
    ADMIN["conversations.delete"](env.s, { project_id: seed.A.id, id: m2.conversation_id });
    expect(env.s.db.get("SELECT COUNT(*) n FROM messages WHERE project_id = ?", seed.A.id)).toEqual({ n: 0 });
    // Agents have no delete tool at all.
    expectCode(() => call(env.s, seed.aCodex, "messages_delete", {}), "invalid");
  });
});

describe("deleting handoffs and checkpoints", () => {
  it("the user can delete them; deleting a task removes its pending handoffs but keeps accepted ones", () => {
    const seed = seedTwoProjects(env.s);
    const t1 = call(env.s, seed.aClaude, "task_create", { title: "Handoff test task" });
    call(env.s, seed.aClaude, "task_claim", { task_id: t1.id });
    const pending = call(env.s, seed.aClaude, "handoff_create", { reason: "test", task_id: t1.id });
    expect(buildGraph(env.s, seed.A.id).nodes.some((n) => n.id === `handoff:${pending.id}`)).toBe(true);
    ADMIN["tasks.delete"](env.s, { project_id: seed.A.id, id: t1.id });
    expect(env.s.db.get("SELECT 1 FROM handoffs WHERE id = ?", pending.id)).toBeUndefined();
    expect(buildGraph(env.s, seed.A.id).nodes.some((n) => n.id === `handoff:${pending.id}`)).toBe(false);

    const t2 = call(env.s, seed.aClaude, "task_create", { title: "Kept" });
    call(env.s, seed.aClaude, "task_claim", { task_id: t2.id });
    const accepted = call(env.s, seed.aClaude, "handoff_create", { reason: "test 2", task_id: t2.id });
    call(env.s, seed.aCodex, "handoff_accept", { handoff_id: accepted.id, review_notes: "Read it, all good, continuing.", tests: "read the test results: pass", next_action: "continue the task" });
    ADMIN["tasks.delete"](env.s, { project_id: seed.A.id, id: t2.id });
    expect(env.s.db.get("SELECT 1 FROM handoffs WHERE id = ?", accepted.id)).toBeTruthy();

    ADMIN["handoffs.delete"](env.s, { project_id: seed.A.id, id: accepted.id });
    expect(env.s.db.get("SELECT 1 FROM handoffs WHERE id = ?", accepted.id)).toBeUndefined();
    const cp = call(env.s, seed.aClaude, "checkpoint_save", { summary: "cp" });
    ADMIN["checkpoints.delete"](env.s, { project_id: seed.A.id, id: cp.id });
    expect(buildGraph(env.s, seed.A.id).nodes.some((n) => n.id === `checkpoint:${cp.id}`)).toBe(false);
    expectCode(() => ADMIN["handoffs.delete"](env.s, { project_id: seed.B.id, id: pending.id }), "not_found");
  });
});

describe("removing things from the graph", () => {
  it("hide removes the dot (and its links) but keeps the data; show all brings it back", () => {
    const seed = seedTwoProjects(env.s);
    const m = createMemory(env.s, seed.A.id, { title: "Noise", content: "x", category: "documentation" }).memory;
    const nodeId = `memory:${m.id}`;
    expect(buildGraph(env.s, seed.A.id).nodes.some((n) => n.id === nodeId)).toBe(true);
    ADMIN["graph.hide"](env.s, { project_id: seed.A.id, node_id: nodeId });
    const g = buildGraph(env.s, seed.A.id) as any;
    expect(g.nodes.some((n: any) => n.id === nodeId)).toBe(false);
    expect(g.edges.some((e: any) => e.source === nodeId || e.target === nodeId)).toBe(false);
    expect(g.hidden_count).toBe(1);
    expect(env.s.db.get("SELECT 1 FROM memories WHERE id = ?", m.id)).toBeTruthy(); // data untouched
    ADMIN["graph.unhide_all"](env.s, { project_id: seed.A.id });
    expect(buildGraph(env.s, seed.A.id).nodes.some((n) => n.id === nodeId)).toBe(true);
    expectCode(() => ADMIN["graph.hide"](env.s, { project_id: seed.A.id, node_id: `project:${seed.A.id}` }), "invalid");
  });

  it("agents can follow graph links, but only inside their own project", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "memory_search", { query: "x" });
    const bug = call(env.s, seed.aClaude, "memory_create", { title: "Bug: crash", content: "x", category: "known_bug" }).memory;
    const fix = call(env.s, seed.aClaude, "memory_create", { title: "Fix: null check", content: "y", category: "bug_fix" }).memory;
    call(env.s, seed.aClaude, "memory_connect", { from_id: bug.id, to_id: fix.id, relation: "fixed by" });
    const r = call(env.s, seed.aCodex, "graph_links", { item_id: bug.id });
    expect(r.item.type).toBe("bug");
    expect(r.links).toContainEqual(expect.objectContaining({ direction: "outgoing", relation: "fixed by", other: expect.objectContaining({ id: fix.id }) }));
    const bOnly = createMemory(env.s, seed.B.id, { title: "B secret", content: "z", category: "requirement" }).memory;
    expectCode(() => call(env.s, seed.aCodex, "graph_links", { item_id: bOnly.id }), "not_found");
  });

  it("your own messages are linked to the project instead of floating", () => {
    const seed = seedTwoProjects(env.s);
    const msg = sendMessage(env.s, seed.A.id, { body: "hello agents" });
    const g = buildGraph(env.s, seed.A.id);
    // It hangs off its chat, and the chat hangs off the project, so nothing floats.
    const chat = g.edges.find((e) => e.target === `message:${msg.id}` && e.label === "in chat");
    expect(chat).toBeTruthy();
    expect(g.edges.some((e) => e.target === chat!.source && e.source.startsWith("project:"))).toBe(true);
  });
});
