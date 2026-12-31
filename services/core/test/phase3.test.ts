// Phase 3 (memory): rejected memories hidden from agents, duplicates and conflicts, merging,
// bulk review, and the context preview.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemory, getMemory, updateMemory, listMemories } from "../src/domains/memories.js";
import * as health from "../src/domains/memoryHealth.js";
import { projectContext } from "../src/domains/handoffs.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const add = (projectId: string, title: string, content: string, category = "coding_convention", extra: any = {}) =>
  createMemory(env.s, projectId, { title, content, category: category as any, ...extra }).memory;

describe("rejected memories are hidden from agents", () => {
  it("search, get, related, graph links and the context package skip them; the vault still lists them", () => {
    const seed = seedTwoProjects(env.s);
    const keep = add(seed.A.id, "Use Tailwind for styling", "All components use Tailwind classes", "coding_convention", { pinned: true });
    const bad = add(seed.A.id, "Use Bootstrap for styling", "Bootstrap classes everywhere", "coding_convention");
    call(env.s, seed.aClaude, "memory_connect", { from_id: keep.id, to_id: bad.id });
    updateMemory(env.s, seed.A.id, bad.id, { review_status: "rejected" });

    expect(call(env.s, seed.aClaude, "memory_search", { query: "styling" }).map((m: any) => m.id)).toEqual([keep.id]);
    expectCode(() => call(env.s, seed.aClaude, "memory_get", { memory_id: bad.id }), "not_found");
    expect(call(env.s, seed.aClaude, "memory_get_related", { memory_id: keep.id })).toEqual([]);
    expect(call(env.s, seed.aClaude, "graph_links", { item_id: keep.id }).links.some((l: any) => l.other.id === bad.id)).toBe(false);
    expectCode(() => call(env.s, seed.aClaude, "graph_links", { item_id: bad.id }), "not_found");
    const ctx = call(env.s, seed.aClaude, "project_get_context");
    expect(JSON.stringify(ctx)).not.toContain(bad.id);
    expect(ctx.memory_count).toBe(1);
    // The user's vault still has it.
    expect(listMemories(env.s, seed.A.id, { includeRejected: true }).map((m) => m.id)).toContain(bad.id);
  });
});

describe("duplicates and conflicts", () => {
  it("finds duplicates and conflicts across the project, and a dismissed pair stays dismissed", () => {
    const seed = seedTwoProjects(env.s);
    const a = add(seed.A.id, "API base URL", "The API lives at http://localhost:8080/api and needs the X-Key header", "architecture_decision");
    const b = add(seed.A.id, "Base URL of the API", "The API lives at http://localhost:8080/api and needs the X-Key header too", "architecture_decision");
    const c = add(seed.A.id, "Database choice", "We store everything in SQLite with WAL mode on", "architecture_decision");
    const d = add(seed.A.id, "Database choice decision", "Postgres server hosted remotely, migrations through Prisma", "architecture_decision");
    add(seed.A.id, "Unrelated note", "Bananas are yellow", "progress");
    const h = health.memoryHealth(env.s, seed.A.id);
    const find = (x: string, y: string) => h.pairs.find((p) => [p.a.id, p.b.id].sort().join() === [x, y].sort().join());
    expect(find(a.id, b.id)?.kind).toBe("duplicate");
    expect(find(c.id, d.id)?.kind).toBe("conflict");
    expect(h.pairs).toHaveLength(2);
    health.dismissPair(env.s, seed.A.id, a.id, b.id);
    expect(health.memoryHealth(env.s, seed.A.id).pairs).toHaveLength(1);
  });

  it("an agent adding a near-copy is told about it", () => {
    const seed = seedTwoProjects(env.s);
    const first = add(seed.A.id, "Run tests with vitest", "Use npm test which runs vitest across every workspace");
    const copy = { title: "Running the tests", content: "npm test runs vitest across every workspace", category: "coding_convention" };
    expect(() => call(env.s, seed.aCodex, "memory_create", copy)).toThrow(new RegExp(`Not saved: .*${first.id}`)); // refused, and told which one
    const out = call(env.s, seed.aCodex, "memory_create", { ...copy, different: true });
    expect(out.similar.map((x: any) => x.id)).toContain(first.id);
  });

  it("merge keeps one, gathers tags (and text if asked), archives and links the rest", () => {
    const seed = seedTwoProjects(env.s);
    const a = add(seed.A.id, "Port", "Dev server runs on 1420", "coding_convention", { tags: ["dev"] });
    const b = add(seed.A.id, "Port number", "The dev server port is 1420 (Vite)", "coding_convention", { tags: ["vite"] });
    const merged = health.mergeMemories(env.s, seed.A.id, a.id, [b.id], { appendContent: true });
    expect(merged.tags.sort()).toEqual(["dev", "vite"]);
    expect(merged.content).toContain('merged from "Port number"');
    expect(getMemory(env.s, seed.A.id, b.id).archived).toBe(true);
    expect(env.s.db.get<any>("SELECT relation FROM memory_relations WHERE from_id = ? AND to_id = ?", b.id, a.id).relation).toBe("merged into");
    expectCode(() => health.mergeMemories(env.s, seed.A.id, a.id, [a.id]), "invalid");
  });

  it("marking a conflict flags both and links them", () => {
    const seed = seedTwoProjects(env.s);
    const a = add(seed.A.id, "Tabs", "Indent with tabs");
    const b = add(seed.A.id, "Spaces", "Indent with 2 spaces");
    health.markConflict(env.s, seed.A.id, a.id, b.id);
    expect([getMemory(env.s, seed.A.id, a.id).verification, getMemory(env.s, seed.A.id, b.id).verification]).toEqual(["conflicting", "conflicting"]);
  });
});

describe("bulk review", () => {
  it("applies one action to many memories, only within the project, and only for the user", () => {
    const seed = seedTwoProjects(env.s);
    const ids = [1, 2, 3].map((i) => add(seed.A.id, `Note ${i}`, `content ${i}`).id);
    const other = add(seed.B.id, "Other project", "x");
    expect(health.bulkMemories(env.s, seed.A.id, { ids, action: "reject" }).changed).toBe(3);
    expect(ids.map((id) => getMemory(env.s, seed.A.id, id).review_status)).toEqual(["rejected", "rejected", "rejected"]);
    health.bulkMemories(env.s, seed.A.id, { ids: ids.slice(0, 2), action: "verify", verification: "outdated" });
    expect(getMemory(env.s, seed.A.id, ids[0]).verification).toBe("outdated");
    // A memory from another project anywhere in the list stops the whole action.
    expectCode(() => health.bulkMemories(env.s, seed.A.id, { ids: [ids[2], other.id], action: "approve" }), "not_found");
    expect(getMemory(env.s, seed.A.id, ids[2]).review_status).toBe("rejected");
    expectCode(() => health.bulkMemories(env.s, seed.A.id, { ids, action: "approve" }, { actor: "claude", sessionId: null }), "forbidden");
  });
});

describe("context preview", () => {
  it("shows exactly the agent's context, what's hidden, and its size", () => {
    const seed = seedTwoProjects(env.s);
    add(seed.A.id, "Visible", "shown to agents");
    const bad = add(seed.A.id, "Rejected one", "hidden");
    updateMemory(env.s, seed.A.id, bad.id, { review_status: "rejected" });
    const p = health.contextPreview(env.s, seed.A.id, "claude", (pid) => projectContext(env.s, pid));
    expect(p.hidden).toEqual([{ id: bad.id, title: "Rejected one", reason: "rejected by you" }]);
    expect(JSON.stringify(p.context)).not.toContain(bad.id);
    expect(p.approx_tokens).toBeGreaterThan(10);
  });
});

describe("duplicate detection ignores look-alike notes about different files", () => {
  it("test results for two different tools aren't duplicates; two notes about the same file can be", () => {
    const seed = seedTwoProjects(env.s);
    add(seed.A.id, "Test: history.py", "Ran python src/reports/history.py --test; exact output: history: PASS; exit 0.", "testing_result");
    add(seed.A.id, "Test: export_txt.py", "Ran python src/reports/export_txt.py --test; exact output: export_txt: PASS; exit 0.", "testing_result");
    expect(health.memoryHealth(env.s, seed.A.id).pairs).toHaveLength(0);
    add(seed.A.id, "Test again: history.py", "Ran python src/reports/history.py --test; exact output: history: PASS; exit 0 (second run).", "testing_result");
    expect(health.memoryHealth(env.s, seed.A.id).pairs).toHaveLength(1);
  });
});
