// Lesson skills filled in, clean runs, cancelling a plan,
// agents building Canvas boards, library auto-fill, and Rojo started from Brimtail.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mem from "../src/domains/memories.js";
import * as team from "../src/domains/team.js";
import * as vault from "../src/domains/vault.js";
import * as lib from "../src/domains/library.js";
import * as br from "../src/bridges.js";
import { lockMemory } from "../src/domains/lockedNotes.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  br.stopRojo(env.s);
  env.cleanup();
});

const journal = (pid: string, skill: string) => mem.listMemories(env.s, pid, {}).filter((m) => m.path === `Skills/${skill}`);

describe("lessons always have a skill", () => {
  it("fills an empty skill from the group or the text", () => {
    const seed = seedTwoProjects(env.s);
    const a = call(env.s, seed.aClaude, "memory_create", { title: "Slash particles too big", content: "Keep VFX sparks small", template: "lesson", path: "Test/Brimtail", properties: { tier: "3" } }).memory;
    expect(a.properties).toMatchObject({ skill: "vfx", tier: "3" });
    const b = mem.createMemory(env.s, seed.A.id, { title: "Anything", content: "x", category: "example", path: "Skills/animation" }).memory;
    expect(b.properties!.skill).toBe("animation");
    // Your own choice is kept; other categories are left alone.
    const c = mem.createMemory(env.s, seed.A.id, { title: "Slash", content: "vfx", category: "lesson", properties: { skill: "design" } }).memory;
    expect(c.properties!.skill).toBe("design");
    expect(mem.createMemory(env.s, seed.A.id, { title: "VFX notes", content: "x", category: "documentation" }).memory.properties?.skill).toBeUndefined();
  });
});

describe("every finished task leaves a lesson", () => {
  it("a clean run is recorded per task, with what was done", () => {
    const seed = seedTwoProjects(env.s);
    for (const [title, didnt] of [["Fire slash VFX", "Nothing failed."], ["Ice slash VFX", "nothing went wrong"], ["Wind slash VFX", "n/a"]]) {
      const t = call(env.s, seed.aCodex, "task_create", { title, assigned_agent: "codex", acceptance_criteria: ["glows"], related_files: ["vfx/slash.lua"] });
      const c = call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
      const lessons = [...c.lessons.checklist, ...c.lessons.examples].map((l: any) => ({ lesson_id: l.id, helped: true }));
      call(env.s, seed.aCodex, "task_complete", { task_id: t.id, lessons, summary: `${title} done`, criteria_done: [0], what_worked: "Additive trail", what_didnt: didnt });
    }
    const titles = journal(seed.A.id, "vfx").map((m) => m.title).sort();
    // One clean run per task (not merged), no "Nothing failed." lesson, "worked" merged as a repeat.
    expect(titles).toEqual(["Clean run: Fire slash VFX", "Clean run: Ice slash VFX", "Clean run: Wind slash VFX", "Worked: Additive trail"]);
    const run = journal(seed.A.id, "vfx").find((m) => m.title === "Clean run: Fire slash VFX")!;
    expect(run.content).toMatch(/Nothing went wrong[\s\S]*What worked: Additive trail[\s\S]*What was done: Fire slash VFX done[\s\S]*Start from: vfx\/slash.lua/);
    expect(run.properties).toMatchObject({ polarity: "do", source: "completion" });
    // A real problem is still a lesson, and then there's no clean run.
    const t = call(env.s, seed.aCodex, "task_create", { title: "Earth slash VFX", assigned_agent: "codex", acceptance_criteria: ["x"] });
    const c = call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    const lessons = [...c.lessons.checklist, ...c.lessons.examples].map((l: any) => ({ lesson_id: l.id, helped: true }));
    call(env.s, seed.aCodex, "task_complete", { task_id: t.id, lessons, summary: "ok", criteria_done: [0], what_worked: "Dust burst", what_didnt: "Rocks clipped through the floor until I raised them" });
    const after = journal(seed.A.id, "vfx").map((m) => m.title);
    expect(after).toContain("Rocks clipped through the floor until I raised them");
    expect(after).not.toContain("Clean run: Earth slash VFX");
  });
});

describe("cancelling a plan", () => {
  it("only you; it stops being the open plan and the agents are told without waking", () => {
    const seed = seedTwoProjects(env.s);
    for (const t of [seed.aClaude, seed.aCodex]) call(env.s, t, "agent_share_capabilities", { strengths: ["testing"] });
    const p = call(env.s, seed.aCodex, "plan_propose", { title: "Old smoke test", tasks: [{ title: "Probe", assigned_agent: "codex", acceptance_criteria: ["ok"], skill_area: "testing" }] });
    expect(() => team.cancelPlan(env.s, seed.A.id, p.id, { actor: "claude", sessionId: null })).toThrow(/Only the user/);
    const c = team.cancelPlan(env.s, seed.A.id, p.id);
    expect(c.status).toBe("rejected");
    expect(c.responses.at(-1)).toMatchObject({ agent: "user", notes: "Cancelled by you" });
    expect(team.listPlans(env.s, seed.A.id, { activeOnly: true })).toEqual([]);
    expect(() => team.cancelPlan(env.s, seed.A.id, p.id)).toThrow(/nothing to cancel/);
    const note = env.s.db.get<any>("SELECT body, metadata FROM messages WHERE recipient = 'codex' AND body LIKE '%cancelled the plan%'");
    expect(JSON.parse(note.metadata)).toMatchObject({ no_wake: true });
    // A new plan can be proposed now.
    expect(call(env.s, seed.aClaude, "plan_propose", { title: "New plan", tasks: [{ title: "Do it", assigned_agent: "claude", acceptance_criteria: ["ok"], skill_area: "testing" }] }).status).toBe("proposed");
  });
});

describe("agents build Canvas boards", () => {
  it("create a named board with placed, connected cards; change only their own", () => {
    const seed = seedTwoProjects(env.s);
    const m = mem.createMemory(env.s, seed.A.id, { title: "Combat design", content: "x", category: "documentation" }).memory;
    const r = call(env.s, seed.aClaude, "canvas_create", {
      title: "Sword game plan",
      cards: [
        { key: "m1", kind: "note", text: "Milestone 1: playable slice" },
        { key: "m2", kind: "note", text: "Milestone 2: content" },
        { key: "design", kind: "memory", memory_id: m.id },
        { key: "far", kind: "note", text: "Placed by hand", x: 900, y: 50 },
      ],
      links: [{ from: "m1", to: "m2", label: "then" }, { from: "design", to: "m1", label: "guides" }],
    });
    const board = vault.getCanvas(env.s, seed.A.id, r.canvas_id);
    expect(board).toMatchObject({ title: "Sword game plan", created_by: "claude" });
    expect(board.data.cards.map((c) => [c.x, c.y])).toEqual([[0, 0], [280, 0], [560, 0], [900, 50]]); // tidy grid, or where asked
    expect(board.data.links.map((l) => l.label)).toEqual(["then", "guides"]);
    expect(board.data.links.every((l) => l.by === "claude")).toBe(true);
    expectCode(() => call(env.s, seed.aClaude, "canvas_create", { title: "Bad", links: [{ from: "x", to: "y" }] }), "not_found");
    // You add a card and an arrow of your own.
    const yours = { id: "mine", kind: "note", text: "My idea", x: 0, y: 400, w: 200, h: 100 };
    vault.saveCanvas(env.s, seed.A.id, r.canvas_id, { data: { cards: [...board.data.cards, yours], links: [...board.data.links, { id: "ul", from: "mine", to: r.card_keys.m1 }] } });
    // Claude moves, edits and removes its own; yours are off limits.
    const upd = call(env.s, seed.aClaude, "canvas_update", {
      canvas_id: r.canvas_id,
      title: "Sword game plan v2",
      move_cards: [{ card_id: r.card_keys.m2, x: 300, y: 200 }],
      edit_cards: [{ card_id: r.card_keys.m1, text: "Milestone 1: playable slice (done)" }],
      remove_cards: [r.card_keys.far],
      add_cards: [{ key: "m3", kind: "note", text: "Milestone 3: polish" }],
      add_links: [{ from: r.card_keys.m2, to: "m3", label: "then" }],
    });
    expect(upd).toMatchObject({ title: "Sword game plan v2", cards: 5 });
    expectCode(() => call(env.s, seed.aClaude, "canvas_update", { canvas_id: r.canvas_id, move_cards: [{ card_id: "mine", x: 1, y: 1 }] }), "forbidden");
    expectCode(() => call(env.s, seed.aClaude, "canvas_update", { canvas_id: r.canvas_id, remove_cards: ["mine"] }), "forbidden");
    expectCode(() => call(env.s, seed.aClaude, "canvas_update", { canvas_id: r.canvas_id, remove_links: ["ul"] }), "forbidden");
    // Codex can add to Claude's board but not rename it or move Claude's cards.
    expectCode(() => call(env.s, seed.aCodex, "canvas_update", { canvas_id: r.canvas_id, title: "x" }), "forbidden");
    expectCode(() => call(env.s, seed.aCodex, "canvas_update", { canvas_id: r.canvas_id, move_cards: [{ card_id: r.card_keys.m1, x: 1, y: 1 }] }), "forbidden");
    call(env.s, seed.aCodex, "canvas_update", { canvas_id: r.canvas_id, add_cards: [{ key: "c", kind: "note", text: "Codex: VFX goes here" }], add_links: [{ from: "c", to: r.card_keys.m1 }] });
    const end = vault.getCanvas(env.s, seed.A.id, r.canvas_id).data;
    expect(end.cards.find((c) => c.id === "mine")).toMatchObject({ x: 0, y: 400, text: "My idea" });
    expect(end.cards.find((c) => c.id === r.card_keys.m1)!.text).toMatch(/done/);
    // Another project can't see it.
    expectCode(() => call(env.s, seed.bClaude, "canvas_update", { canvas_id: r.canvas_id, add_cards: [{ kind: "note", text: "x" }] }), "not_found");
  });
});

describe("library auto-fill", () => {
  it("every memory is also in the library, says where it came from, and stays current", () => {
    const seed = seedTwoProjects(env.s);
    const a = mem.createMemory(env.s, seed.A.id, { title: "Sword stats", content: "damage 10", category: "documentation" }).memory;
    mem.createMemory(env.s, seed.B.id, { title: "Bow stats", content: "range 40", category: "documentation" });
    const secret = mem.createMemory(env.s, seed.A.id, { title: "Secret", content: "x", category: "documentation" }).memory;
    lockMemory(env.s, seed.A.id, secret.id, "pass1234", { actor: "user", sessionId: null });
    const gone = mem.createMemory(env.s, seed.A.id, { title: "Old note", content: "x", category: "documentation" }).memory;
    expect(lib.syncAllToLibrary(env.s)).toEqual({ added: 3, updated: 0, removed: 0 });
    const items = lib.searchLibrary(env.s, {});
    expect(items.map((i) => i.title).sort()).toEqual(["Bow stats", "Old note", "Sword stats"]);
    expect(items.find((i) => i.title === "Sword stats")).toMatchObject({ source_project_name: "Project A", contributed_by: "brimtail (auto)", properties: { came_from: 'Project "Project A"' } });
    // Nothing changed: nothing rewritten.
    expect(lib.syncAllToLibrary(env.s)).toEqual({ added: 0, updated: 0, removed: 0 });
    // Edits follow; deleted memories leave.
    env.s.db.run("UPDATE memories SET updated_at = ? WHERE id = ?", new Date(Date.now() + 1000).toISOString(), a.id);
    mem.updateMemory(env.s, seed.A.id, a.id, { content: "damage 12" });
    mem.deleteMemory(env.s, seed.A.id, gone.id);
    expect(lib.syncProjectToLibrary(env.s, seed.A.id)).toMatchObject({ updated: 1, removed: 1 });
    expect(lib.searchLibrary(env.s, { query: "Sword stats" })[0].content).toBe("damage 12");
    // One you sent yourself stays even when the memory goes.
    const keep = mem.createMemory(env.s, seed.B.id, { title: "Keep me", content: "x", category: "documentation" }).memory;
    lib.addFromMemory(env.s, seed.B.id, keep.id);
    mem.deleteMemory(env.s, seed.B.id, keep.id);
    lib.syncProjectToLibrary(env.s, seed.B.id);
    expect(lib.searchLibrary(env.s, { query: "Keep me" })).toHaveLength(1);
    // Off: nothing added.
    env.s.updateSettings({ library_autofill: false });
    mem.createMemory(env.s, seed.A.id, { title: "After off", content: "x", category: "documentation" });
    expect(lib.syncAllToLibrary(env.s)).toEqual({ added: 0, updated: 0, removed: 0 });
    // Reading still needs project access.
    expectCode(() => call(env.s, seed.bClaude, "library_search", { query: "Sword" }), "forbidden");
  });
});

describe("Rojo from Brimtail", () => {
  it("needs the folder, runs one at a time, and stops", async () => {
    const seed = seedTwoProjects(env.s);
    expect(() => br.startRojo(env.s, seed.A.id)).toThrow(/Rojo folder first/);
    const dir = path.join(env.dir, "game");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "default.project.json"), "{}");
    br.setRojo(env.s, seed.A.id, dir);
    expect(() => br.startRojo(env.s, seed.A.id, "codex")).toThrow(/Only the user/);
    // A stand-in for rojo.exe: Node printing what Rojo prints, then waiting.
    const fake = path.join(env.dir, "fake-rojo.mjs");
    fs.writeFileSync(fake, "console.log('Rojo server listening:');console.log('  Port:    34872');setInterval(()=>{},1000);");
    process.env.ROJO_PATH = process.execPath;
    try {
      expect(br.findRojo()).toBe(process.execPath);
      // Node runs the script named by "serve" -> make that file exist in the cwd.
      fs.copyFileSync(fake, path.join(dir, "serve"));
      br.startRojo(env.s, seed.A.id);
      for (let i = 0; i < 50 && !(br.rojoStatus(env.s) as any).port; i++) await new Promise((r) => setTimeout(r, 100));
      expect(br.rojoStatus(env.s)).toMatchObject({ running: true, listening: true, port: 34872, dir });
      expect(br.startRojo(env.s, seed.A.id)).toMatchObject({ running: true }); // same folder: no second one
      br.stopRojo(env.s);
      expect(br.rojoStatus(env.s)).toEqual({ running: false });
    } finally {
      delete process.env.ROJO_PATH;
    }
  });
});
