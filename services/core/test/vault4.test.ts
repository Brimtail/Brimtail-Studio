// Vault phase 5: smart lists, the daily journal, the Markdown folder copy and Canvas boards.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mem from "../src/domains/memories.js";
import * as vault from "../src/domains/vault.js";
import { lockMemory } from "../src/domains/lockedNotes.js";
import { sendMessage } from "../src/domains/messages.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("smart lists", () => {
  it("filter by category, verification, who, when, group, property and text", () => {
    const seed = seedTwoProjects(env.s);
    const cdx = call(env.s, seed.aCodex, "memory_create", { title: "Use Rojo for scripts", content: "Scripts as files", category: "architecture_decision" }).memory;
    call(env.s, seed.aClaude, "memory_create", { title: "Use one RemoteEvent per action", content: "x", category: "architecture_decision" });
    mem.createMemory(env.s, seed.A.id, { title: "Sword stats", content: "damage 10", category: "documentation", path: "Game/Weapons", properties: { tier: "3" } });
    mem.createMemory(env.s, seed.A.id, { title: "Axe stats", content: "damage 14", category: "documentation", path: "Game/Weapons", properties: { tier: "1" } });
    const titles = (q: any) => vault.runQuery(env.s, seed.A.id, q).map((m) => m.title).sort();
    // The preset "Unverified decisions from Codex this week".
    expect(vault.runSavedQuery(env.s, seed.A.id, "preset:unverified-decisions-codex-week").map((m) => m.id)).toEqual([cdx.id]);
    expect(titles({ category: "architecture_decision", agent: "claude" })).toEqual(["Use one RemoteEvent per action"]);
    expect(titles({ path: "Game", property: { key: "tier", op: ">=", value: "2" } })).toEqual(["Sword stats"]);
    expect(titles({ text: "damage 14" })).toEqual(["Axe stats"]);
    expect(titles({ since_days: 1, category: "documentation" })).toEqual(["Axe stats", "Sword stats"]);
    expectCode(() => vault.runQuery(env.s, seed.A.id, { category: "nope" } as any), "invalid");
    // Saved, listed, run, deleted.
    const q = vault.saveQuery(env.s, seed.A.id, { name: "Strong weapons", query: { path: "Game/Weapons", property: { key: "tier", op: ">=", value: "3" } } });
    expect(vault.listQueries(env.s, seed.A.id).find((x) => x.id === q.id)!.name).toBe("Strong weapons");
    expect(vault.runSavedQuery(env.s, seed.A.id, q.id).map((m) => m.title)).toEqual(["Sword stats"]);
    // Agents can run it too, but never in another project.
    expect(call(env.s, seed.aCodex, "memory_query", { list_id: q.id }).memories.map((m: any) => m.title)).toEqual(["Sword stats"]);
    expectCode(() => call(env.s, seed.bClaude, "memory_query", { list_id: q.id }), "not_found");
    expect(call(env.s, seed.bClaude, "memory_query", { category: "documentation" }).total).toBe(0);
    vault.deleteQuery(env.s, seed.A.id, q.id);
    expect(vault.listQueries(env.s, seed.A.id).some((x) => x.id === q.id)).toBe(false);
  });

  it("agents never see what you rejected", () => {
    const seed = seedTwoProjects(env.s);
    const m = mem.createMemory(env.s, seed.A.id, { title: "Bad idea", content: "x", category: "documentation" }).memory;
    mem.updateMemory(env.s, seed.A.id, m.id, { review_status: "rejected" });
    expectCode(() => call(env.s, seed.aCodex, "memory_query", { review_status: "rejected" }), "invalid"); // not a filter agents have
    expect(call(env.s, seed.aCodex, "memory_query", { category: "documentation" }).total).toBe(0);
    expect(vault.runQuery(env.s, seed.A.id, { review_status: "rejected" }).map((x) => x.title)).toEqual(["Bad idea"]);
  });
});

describe("daily journal", () => {
  it("is written from the day's real records, only on days something happened", () => {
    const seed = seedTwoProjects(env.s);
    const today = vault.localDate();
    expect(vault.journalText(env.s, seed.A.id, today)).toBeNull();
    sendMessage(env.s, seed.A.id, { body: "Build the sword" });
    const t = call(env.s, seed.aCodex, "task_create", { title: "Sword model", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "Beveled edges looked sharp", what_didnt: "nothing" });
    call(env.s, seed.aCodex, "memory_create", { title: "Sword uses 400 tris", content: "budget", category: "documentation" });
    const j = vault.journalText(env.s, seed.A.id, today)!;
    expect(j.title).toBe(`Journal: ${today}`);
    expect(j.content).toMatch(/## Finished\n- Sword model \(Codex\)/);
    expect(j.content).toMatch(/## New tasks\n- Sword model \(Codex\)/);
    expect(j.content).toMatch(/## Learned\n- \[\[Worked: Beveled edges looked sharp\]\] \(3d_modeling\)/);
    expect(j.content).toMatch(/## Memories saved\n- \[\[Sword uses 400 tris\]\]/);
    expect(j.content).toMatch(/## Chats\n- General: 1 from you, \d+ from the agents and Brimtail/);
    const id = vault.refreshJournal(env.s, seed.A.id, today)!;
    expect(mem.getMemory(env.s, seed.A.id, id)).toMatchObject({ path: "Journal", category: "progress", verification: "confirmed", properties: { journal_date: today } });
    expect(vault.refreshJournal(env.s, seed.A.id, today)).toBe(id); // one per day
    expect(mem.getMemory(env.s, seed.A.id, id).revision).toBe(1);
    // A day with nothing: no journal. Project B saw none of this.
    expect(vault.refreshJournal(env.s, seed.A.id, "2001-01-01")).toBeNull();
    expect(vault.journalText(env.s, seed.B.id, today)).toBeNull();
  });
});

describe("Markdown folder copy", () => {
  it("writes one file per memory in group folders, keeps locked notes locked, removes only its own files", () => {
    const seed = seedTwoProjects(env.s);
    const dir = path.join(env.dir, "obsidian");
    expectCode(() => vault.setSync(env.s, seed.A.id, { dir, enabled: true }), "invalid"); // must exist
    expectCode(() => vault.setSync(env.s, seed.A.id, { dir: "relative/folder", enabled: true }), "invalid");
    fs.mkdirSync(dir);
    expectCode(() => vault.setSync(env.s, seed.A.id, { dir, enabled: true }, { actor: "codex", sessionId: null }), "forbidden");
    const a = mem.createMemory(env.s, seed.A.id, { title: "Sword: stats?", content: "See [[Axe]]", category: "documentation", path: "Game/Weapons", properties: { tier: "3" }, tags: ["combat"] }).memory;
    const secret = mem.createMemory(env.s, seed.A.id, { title: "Secret plan", content: "the real text", category: "documentation" }).memory;
    lockMemory(env.s, seed.A.id, secret.id, "pass1234", { actor: "user", sessionId: null });
    fs.writeFileSync(path.join(dir, "my own note.md"), "mine");
    const st = vault.setSync(env.s, seed.A.id, { dir, enabled: true });
    expect(st).toMatchObject({ enabled: true, files: 2, last_error: null });
    const file = path.join(dir, "Game", "Weapons", "Sword- stats-.md");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toMatch(/^---\nbrimtail_id: mem_/);
    expect(text).toMatch(/tags: \["combat"\]/);
    expect(text).toMatch(/tier: "3"/);
    expect(text).toMatch(/# Sword: stats\?\n\nSee \[\[Axe\]\]/);
    const locked = fs.readFileSync(path.join(dir, "Secret plan.md"), "utf8");
    expect(locked).not.toMatch(/the real text/);
    expect(locked).toMatch(/locked: true/);
    // Moved to another group: the old file goes, the new one appears. Deleted: its file goes.
    mem.updateMemory(env.s, seed.A.id, a.id, { path: "Game/Old" });
    expect(vault.syncVault(env.s, seed.A.id)).toEqual({ written: 1, removed: 1 });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(dir, "Game", "Old", "Sword- stats-.md"))).toBe(true);
    mem.deleteMemory(env.s, seed.A.id, secret.id);
    expect(vault.syncVault(env.s, seed.A.id).removed).toBe(1);
    // Your own file is never touched.
    expect(fs.readFileSync(path.join(dir, "my own note.md"), "utf8")).toBe("mine");
    // Off: nothing is written.
    vault.setSync(env.s, seed.A.id, { dir, enabled: false });
    mem.createMemory(env.s, seed.A.id, { title: "After", content: "x", category: "documentation" });
    expect(vault.syncVault(env.s, seed.A.id)).toEqual({ written: 0, removed: 0 });
    expect(fs.existsSync(path.join(dir, "After.md"))).toBe(false);
  });
});

describe("Canvas", () => {
  it("boards hold memory, note and image cards with links; checked against the project", () => {
    const seed = seedTwoProjects(env.s);
    const m = mem.createMemory(env.s, seed.A.id, { title: "Sword", content: "x", category: "documentation" }).memory;
    const other = mem.createMemory(env.s, seed.B.id, { title: "B only", content: "x", category: "documentation" }).memory;
    const c = vault.createCanvas(env.s, seed.A.id, { title: "Combat ideas" });
    const saved = vault.saveCanvas(env.s, seed.A.id, c.id, {
      data: {
        cards: [
          { id: "a", kind: "memory", ref: m.id, x: 0, y: 0, w: 200, h: 100 },
          { id: "b", kind: "note", text: "Parry window 0.2s", x: 300, y: 0, w: 5, h: 99999 },
        ],
        links: [{ id: "l1", from: "a", to: "b", label: "tuning" }, { id: "l2", from: "a", to: "gone" }],
      },
    });
    expect(saved.data.cards[1]).toMatchObject({ w: 80, h: 1200 }); // sizes kept sensible
    expect(saved.data.links).toEqual([{ id: "l1", from: "a", to: "b", label: "tuning" }]); // link to a missing card dropped
    // Another project's memory can't be put on this board.
    expectCode(() => vault.saveCanvas(env.s, seed.A.id, c.id, { data: { cards: [{ id: "x", kind: "memory", ref: other.id, x: 0, y: 0, w: 200, h: 100 }], links: [] } }), "not_found");
    expect(vault.listCanvases(env.s, seed.A.id)).toEqual([expect.objectContaining({ title: "Combat ideas", cards: 2, links: 1 })]);
    // Agents read boards and add to them, but can't remove your cards; project B can't see it.
    expect(call(env.s, seed.aClaude, "canvas_get", { canvas_id: c.id }).data.cards).toHaveLength(2);
    const added = call(env.s, seed.aClaude, "canvas_add_card", { canvas_id: c.id, kind: "note", text: "Add a hit-stop of 50ms", link_to: "b", link_label: "and" });
    const after = vault.getCanvas(env.s, seed.A.id, c.id).data;
    expect(after.cards.map((k) => k.id)).toEqual(["a", "b", added.card_id]);
    expect(after.cards[2]).toMatchObject({ kind: "note", color: "claude", y: 1240 });
    expect(after.links).toContainEqual(expect.objectContaining({ from: "b", to: added.card_id, label: "and" }));
    expectCode(() => call(env.s, seed.bClaude, "canvas_get", { canvas_id: c.id }), "not_found");
    expectCode(() => call(env.s, seed.aClaude, "canvas_add_card", { canvas_id: c.id, kind: "memory", memory_id: other.id }), "not_found");
    vault.deleteCanvas(env.s, seed.A.id, c.id);
    expect(vault.listCanvases(env.s, seed.A.id)).toEqual([]);
  });
});
