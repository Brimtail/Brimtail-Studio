// The shared library across projects: per-project access, copies with provenance, contributions
// that wait for the user, its own graph, and nothing crossing projects any other way.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mem from "../src/domains/memories.js";
import * as lib from "../src/domains/library.js";
import * as learn from "../src/domains/learning.js";
import { lockMemory } from "../src/domains/lockedNotes.js";
import { sendMessage } from "../src/domains/messages.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const AGENT = { actor: "codex" as const, sessionId: null };

/** Project A learned things; the user put two of them in the library. */
function seeded() {
  const seed = seedTwoProjects(env.s);
  const lesson = learn.recordLesson(env.s, seed.A.id, { skill: "vfx", title: "Keep slash particles small", text: "Scale 0.3; big ones look cheap.", source: "review", severity: "major" })!;
  const ex = mem.createMemory(env.s, seed.A.id, { title: "Fire slash recipe", content: "Additive trail + sparks", category: "example", path: "Skills/vfx", properties: { skill: "vfx" }, related_ids: [{ id: lesson.memory_id, relation: "follows" }] }).memory;
  const a = lib.addFromMemory(env.s, seed.A.id, lesson.memory_id);
  const b = lib.addFromMemory(env.s, seed.A.id, ex.id);
  return { seed, lesson, ex, a, b };
}

describe("access", () => {
  it("is off by default; only you change it; agents can't search without it", () => {
    const { seed } = seeded();
    expect(lib.getAccess(env.s, seed.B.id)).toBe("off");
    expectCode(() => call(env.s, seed.bClaude, "library_search", { query: "slash" }), "forbidden");
    expectCode(() => lib.setAccess(env.s, seed.B.id, "read", AGENT), "forbidden");
    lib.setAccess(env.s, seed.B.id, "read");
    const r = call(env.s, seed.bClaude, "library_search", { query: "slash particles" }).results;
    expect(r[0]).toMatchObject({ title: "Keep slash particles small", kind: "lesson", skill: "vfx", from_project: "Project A", already_copied_here: false });
    // Read access can't contribute.
    const m = call(env.s, seed.bClaude, "memory_create", { title: "B tip", content: "x", category: "documentation" }).memory;
    expectCode(() => call(env.s, seed.bClaude, "library_contribute", { memory_id: m.id }), "forbidden");
    expect(lib.listAccess(env.s).map((x) => [x.name, x.level])).toEqual([["Project A", "off"], ["Project B", "read"]]);
  });
});

describe("copying", () => {
  it("makes an unverified copy with provenance; lessons keep their skill and get handed over", () => {
    const { seed, a } = seeded();
    lib.setAccess(env.s, seed.B.id, "read");
    const c = call(env.s, seed.bClaude, "library_copy", { item_id: a.id });
    expect(c.already).toBe(false);
    const copy = mem.getMemory(env.s, seed.B.id, c.memory_id);
    expect(copy).toMatchObject({ title: "Keep slash particles small", category: "lesson", path: "Skills/vfx", verification: "unverified" });
    expect(copy.properties).toMatchObject({ library_item: a.id, from_project: "Project A", skill: "vfx" });
    expect(copy.tags).toContain("from-library");
    // Copying twice gives the same memory.
    expect(call(env.s, seed.bClaude, "library_copy", { item_id: a.id })).toEqual({ memory_id: c.memory_id, already: true });
    expect(lib.getItem(env.s, a.id).uses).toBe(1);
    // Project B's VFX tasks now get it with their lessons.
    const t = call(env.s, seed.bClaude, "task_create", { title: "Ice slash VFX", assigned_agent: "claude", acceptance_criteria: ["x"] });
    expect(call(env.s, seed.bClaude, "task_claim", { task_id: t.id }).lessons.checklist.map((l: any) => l.title)).toContain("Keep slash particles small");
    // A copy, not a link: editing it in B leaves the library alone.
    mem.updateMemory(env.s, seed.B.id, c.memory_id, { content: "changed in B" });
    expect(lib.getItem(env.s, a.id).content).toMatch(/Scale 0.3/);
    // Copying into the project it came from just points at the original.
    expect(lib.copyToProject(env.s, seed.A.id, a.id, { actor: "user", sessionId: null })).toEqual({ memory_id: a.source_memory_id, already: true });
    // And a copy can't be sent back in as new.
    expectCode(() => lib.addFromMemory(env.s, seed.B.id, c.memory_id), "conflict");
  });

  it("project B can't reach project A's memories through the library tools", () => {
    const { seed, ex } = seeded();
    lib.setAccess(env.s, seed.B.id, "contribute");
    expectCode(() => call(env.s, seed.bClaude, "library_contribute", { memory_id: ex.id }), "not_found");
    const got = call(env.s, seed.bClaude, "library_get", { item_id: lib.searchLibrary(env.s, { query: "Fire slash recipe" })[0].id }).item;
    expect(got.source_project_id).toBeUndefined(); // no ids from the other project
    expect(got.source_memory_id).toBeUndefined();
    expect(got.links).toEqual([{ id: expect.any(String), title: "Keep slash particles small", relation: "follows", direction: "out" }]);
  });
});

describe("contributions", () => {
  it("wait for your approval; rejected ones never arrive; locked notes can't go", () => {
    const { seed } = seeded();
    lib.setAccess(env.s, seed.A.id, "contribute");
    call(env.s, seed.aCodex, "memory_search", { query: "rig" });
    const good = call(env.s, seed.aCodex, "memory_create", { title: "Rig bones need 0 roll", content: "Else twists", category: "lesson" }).memory;
    const bad = call(env.s, seed.aCodex, "memory_create", { title: "Project-only detail", content: "x", category: "documentation" }).memory;
    const p1 = call(env.s, seed.aCodex, "library_contribute", { memory_id: good.id, note: "helps any rig" });
    const p2 = call(env.s, seed.aCodex, "library_contribute", { memory_id: bad.id });
    expectCode(() => call(env.s, seed.aCodex, "library_contribute", { memory_id: good.id }), "conflict"); // already waiting
    expect(lib.searchLibrary(env.s, { query: "rig bones roll" })).toEqual([]); // not before approval
    expect(lib.listProposals(env.s).map((p) => p.title).sort()).toEqual(["Project-only detail", "Rig bones need 0 roll"]);
    expectCode(() => lib.decideProposal(env.s, p1.proposal_id, true, AGENT), "forbidden");
    const ok = lib.decideProposal(env.s, p1.proposal_id, true);
    lib.decideProposal(env.s, p2.proposal_id, false);
    expect(lib.getItem(env.s, ok.item_id!)).toMatchObject({ title: "Rig bones need 0 roll", contributed_by: "codex", kind: "lesson" });
    expect(lib.searchLibrary(env.s, { query: "Project-only detail" })).toEqual([]);
    expectCode(() => lib.decideProposal(env.s, p2.proposal_id, true), "conflict");
    const secret = mem.createMemory(env.s, seed.A.id, { title: "Secret", content: "x", category: "documentation" }).memory;
    lockMemory(env.s, seed.A.id, secret.id, "pass1234", { actor: "user", sessionId: null });
    expectCode(() => lib.addFromMemory(env.s, seed.A.id, secret.id), "invalid");
    expectCode(() => call(env.s, seed.aCodex, "library_contribute", { memory_id: secret.id }), "invalid");
  });
});

describe("the library graph and the overview", () => {
  it("shows items, skills, source projects and copies; overviews include library matches when allowed", () => {
    const { seed, a } = seeded();
    lib.setAccess(env.s, seed.B.id, "read");
    lib.copyToProject(env.s, seed.B.id, a.id, { actor: "user", sessionId: null });
    const g = lib.libraryGraph(env.s);
    expect(g.nodes.map((n) => n.type).sort()).toEqual(["example", "lesson", "project", "project", "skill"]);
    const labels = g.edges.map((e) => e.label).sort();
    expect(labels).toEqual(["copied to", "follows", "learned in", "learned in", "skill", "skill"]);
    sendMessage(env.s, seed.B.id, { recipient: "claude", body: "Make an ice slash attack with nice VFX particles" });
    const ov = call(env.s, seed.bClaude, "agent_read_inbox", {}).overview;
    expect(ov.shared_library.map((x: any) => x.title)).toContain("Keep slash particles small");
    // Off: no library in the overview.
    lib.setAccess(env.s, seed.B.id, "off");
    expect(learn.overviewFor(env.s, seed.B.id, "ice slash vfx").shared_library).toBeUndefined();
    // Removing an item removes its links and copies' records, not the copies themselves.
    lib.deleteItem(env.s, a.id);
    expect(lib.libraryGraph(env.s).edges.some((e) => e.label === "copied to")).toBe(false);
    expect(mem.listMemories(env.s, seed.B.id, {}).some((m) => m.title === "Keep slash particles small")).toBe(true);
  });
});
