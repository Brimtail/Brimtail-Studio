// Vault phase 2: [[links]] in the text, backlinks, unlinked mentions, revision diffs, title suggestions.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mem from "../src/domains/memories.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const mk = (pid: string, title: string, content: string) => mem.createMemory(env.s, pid, { title, content, category: "documentation" }).memory;

describe("[[links]] and backlinks", () => {
  it("links written in the text connect memories, and stay in step when the text changes", () => {
    const seed = seedTwoProjects(env.s);
    const sword = mk(seed.A.id, "Sword", "A basic sword.");
    const shop = mk(seed.A.id, "Shop", "Sells items.");
    const combat = mk(seed.A.id, "Combat", "Uses the [[sword]] and buys from the [[Shop|shop menu]]. Also [[Missing thing]].");
    expect(mem.backlinks(env.s, seed.A.id, sword.id).map((x) => x.title)).toEqual(["Combat"]);
    expect(mem.backlinks(env.s, seed.A.id, shop.id).map((x) => x.relation)).toEqual([mem.TEXT_LINK]);
    // Remove the sword link from the text: that connection goes; links made by hand stay.
    mem.connectMemories(env.s, seed.A.id, combat.id, sword.id, "depends on");
    mem.updateMemory(env.s, seed.A.id, combat.id, { content: "Buys from the [[Shop]]." });
    expect(mem.backlinks(env.s, seed.A.id, sword.id).map((x) => x.relation)).toEqual(["depends on"]);
    expect(mem.backlinks(env.s, seed.A.id, shop.id).length).toBe(1);
    // Agents see what links here.
    expect(call(env.s, seed.aCodex, "memory_get", { memory_id: shop.id }).links_here).toEqual([{ id: combat.id, title: "Combat", relation: mem.TEXT_LINK }]);
  });

  it("links never cross projects, and an id works too", () => {
    const seed = seedTwoProjects(env.s);
    const bSword = mk(seed.B.id, "Sword", "B's sword");
    const aSword = mk(seed.A.id, "Sword", "A's sword");
    const note = mk(seed.A.id, "Note", `See [[Sword]] and [[${bSword.id}]].`);
    expect(mem.getRelated(env.s, seed.A.id, note.id).map((x) => x.id)).toEqual([aSword.id]);
  });

  it("unlinked mentions are found, and one click turns the mention into a link", () => {
    const seed = seedTwoProjects(env.s);
    const ice = mk(seed.A.id, "Ice slash", "A cold VFX.");
    const fire = mk(seed.A.id, "Fire slash", "Built like the ice slash but warmer.");
    mk(seed.A.id, "Unrelated", "Nice slashing moves."); // not a whole-word mention of "Ice slash"
    expect(mem.unlinkedMentions(env.s, seed.A.id, ice.id).map((x) => x.title)).toEqual(["Fire slash"]);
    const linked = mem.linkMention(env.s, seed.A.id, fire.id, ice.id);
    expect(linked.content).toBe("Built like the [[ice slash]] but warmer.");
    expect(mem.unlinkedMentions(env.s, seed.A.id, ice.id)).toEqual([]);
    expect(mem.backlinks(env.s, seed.A.id, ice.id).map((x) => x.title)).toEqual(["Fire slash"]);
    expectCode(() => mem.linkMention(env.s, seed.A.id, fire.id, ice.id), "invalid"); // nothing plain left to link
  });

  it("shows what changed between two revisions", () => {
    const seed = seedTwoProjects(env.s);
    const m = mk(seed.A.id, "Rules", "line one\nline two\nline three");
    mem.updateMemory(env.s, seed.A.id, m.id, { title: "Game rules", content: "line one\nline 2\nline three\nline four" });
    const d = mem.diffRevisions(env.s, seed.A.id, m.id, 1, 2);
    expect(d).toMatchObject({ added: 2, removed: 1, title_changed: { from: "Rules", to: "Game rules" } });
    expect(d.lines.map((l: any) => `${l.op}${l.text}`)).toEqual(expect.arrayContaining(["+line 2", "-line two", "+line four"]));
  });

  it("suggests titles for [[ as you type", () => {
    const seed = seedTwoProjects(env.s);
    mk(seed.A.id, "Sword of fire", "x");
    mk(seed.A.id, "Long sword", "x");
    expect(mem.suggestTitles(env.s, seed.A.id, "sword").map((x) => x.title)).toEqual(["Sword of fire", "Long sword"]); // starts-with first
  });
});
