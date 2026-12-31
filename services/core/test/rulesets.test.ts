// Rule sets: Base shared by every set, sets per kind of project built on it, one set per project,
// and the rules reaching the agents (rules file, project context) with Team settings filled in.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as rules from "../src/domains/ruleSets.js";
import { updateCollabSettings } from "../src/domains/team.js";
import { updateProject } from "../src/domains/projects.js";
import { writeRulesFiles } from "../src/rulesFile.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());
const AGENT = { actor: "codex" as const, sessionId: null };

describe("built-in sets", () => {
  it("Base plus five kinds of project, each built on Base", () => {
    const list = rules.listRuleSets(env.s);
    expect(list.map((x) => x.name)).toEqual(["Base", "3D art and animation", "App development", "Roblox game", "Web development", "Writing and docs"]);
    for (const x of list.slice(1)) expect(x.parent_id).toBe("rs_base");
    const base = rules.getRuleSet(env.s, "rs_base");
    expect(base.sections.map((x) => x.key)).toEqual(["start", "folder", "work", "after_work", "planning", "chat", "memories", "notes", "finish", "canvas", "lessons", "skills", "teamwork", "never"]);
    // Teamwork is editable text, with the Team settings as placeholders.
    expect(base.sections.find((x) => x.key === "teamwork")!.body).toMatch(/after \{\{max_planning_rounds\}\} plan rounds or \{\{max_review_rounds\}\} review rounds/);
    // Every set has Base's sections first, then its own.
    const roblox = rules.resolveSections(env.s, "rs_roblox");
    expect(roblox.map((x) => x.key).slice(0, 14)).toEqual(base.sections.map((x) => x.key));
    expect(roblox.map((x) => x.key).slice(14)).toEqual(["roblox_build", "roblox_code", "roblox_assets", "roblox_test"]);
  });
});

describe("new built-in sections", () => {
  it("reach a Base made before them, once; deleting one afterwards sticks", () => {
    rules.listRuleSets(env.s); // made, with Planning
    const base = rules.getRuleSet(env.s, "rs_base");
    // Like an older Base without Planning:
    env.s.db.run("UPDATE rule_sets SET sections = ? WHERE id = 'rs_base'", JSON.stringify(base.sections.filter((x) => x.key !== "planning")));
    env.s.db.run("DELETE FROM rule_set_upgrades");
    const fresh = makeStudioLike();
    expect(rules.getRuleSet(fresh, "rs_base").sections.map((x) => x.key).slice(0, 4)).toEqual(["start", "folder", "work", "planning"]);
    // You delete it: it stays deleted.
    const b = rules.getRuleSet(fresh, "rs_base");
    rules.saveRuleSet(fresh, { ...b, sections: b.sections.filter((x) => x.key !== "planning") });
    expect(rules.getRuleSet(makeStudioLike(), "rs_base").sections.some((x) => x.key === "planning")).toBe(false);
  });
});

/** The same database seen by a freshly started Brimtail. */
function makeStudioLike() {
  return new (env.s.constructor as any)(env.s.db, env.dir);
}

describe("a project's rules", () => {
  it("Base by default; the chosen set after; Team settings filled in; in context and the rules file", () => {
    const seed = seedTwoProjects(env.s);
    let text = rules.renderRules(env.s, seed.A.id);
    expect(text).toMatch(/^Rule set: Base/);
    expect(text).toMatch(/\*\*Replying in chat\*\*/);
    expect(text).toMatch(/after 5 plan rounds or 3 review rounds/);
    expect(text).not.toMatch(/\{\{/);
    updateCollabSettings(env.s, seed.A.id, { max_planning_rounds: 7, approval_policy: "approve_plans" });
    rules.setProjectRuleSet(env.s, seed.A.id, "rs_roblox");
    text = rules.renderRules(env.s, seed.A.id);
    expect(text).toMatch(/^Rule set: Roblox game/);
    expect(text).toMatch(/after 7 plan rounds/);
    expect(text).toMatch(/The user approves every plan/);
    expect(text).toMatch(/\*\*Building the game\*\*[\s\S]*bridge_asset_check/);
    // The agents get it in project_get_context.
    const ctx = call(env.s, seed.aCodex, "project_get_context", {});
    expect(JSON.stringify(ctx)).toContain("Rule set: Roblox game");
    // Project B keeps Base.
    expect(rules.renderRules(env.s, seed.B.id)).toMatch(/^Rule set: Base/);
    // Rules files: written with the set, and refreshed when the set changes.
    const dir = path.join(env.dir, "game");
    fs.mkdirSync(dir);
    updateProject(env.s, seed.A.id, { root_path: dir });
    writeRulesFiles(env.s, seed.A.id);
    expect(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8")).toMatch(/Rule set: Roblox game[\s\S]*Building the game/);
    const base = rules.getRuleSet(env.s, "rs_base");
    rules.saveRuleSet(env.s, { ...base, sections: base.sections.map((x) => (x.key === "chat" ? { ...x, body: "Always reply in one line." } : x)) });
    for (const f of ["CLAUDE.md", "AGENTS.md"]) expect(fs.readFileSync(path.join(dir, f), "utf8")).toMatch(/Always reply in one line\./);
    // ...and every set sees the Base change.
    expect(rules.resolveSections(env.s, "rs_web").find((x) => x.key === "chat")!.body).toBe("Always reply in one line.");
  });
});

describe("your own sets", () => {
  it("built on another set, can't change Base sections, can change the parent's own", () => {
    const seed = seedTwoProjects(env.s);
    expect(() => rules.saveRuleSet(env.s, { name: "Mine", sections: [{ title: "Hi", body: "x" }] }, AGENT)).toThrow(/Only the user/);
    expect(() => rules.saveRuleSet(env.s, { name: "Bad", parent_id: "rs_roblox", sections: [{ key: "memories", title: "Memories", body: "x" }] })).toThrow(/Base section/);
    const obby = rules.saveRuleSet(env.s, {
      name: "Roblox obby",
      parent_id: "rs_roblox",
      sections: [
        { key: "roblox_test", title: "Testing and done", body: "Every stage must be beatable in a playtest." },
        { title: "Obby design", body: "Checkpoints every stage; difficulty rises slowly." },
      ],
    });
    const keys = rules.resolveSections(env.s, obby.id);
    expect(keys.find((x) => x.key === "roblox_test")).toMatchObject({ body: "Every stage must be beatable in a playtest.", from: "Roblox obby" });
    expect(keys.find((x) => x.key === "roblox_build")!.from).toBe("Roblox game");
    expect(keys.at(-1)).toMatchObject({ key: "obby_design", title: "Obby design" });
    // No loops.
    expect(() => rules.saveRuleSet(env.s, { ...rules.getRuleSet(env.s, "rs_roblox"), parent_id: obby.id })).toThrow(/built on itself/);
    // Deleting it moves its projects to the set it was built on.
    rules.setProjectRuleSet(env.s, seed.A.id, obby.id);
    rules.deleteRuleSet(env.s, obby.id);
    expect(rules.projectRuleSetId(env.s, seed.A.id)).toBe("rs_roblox");
    expectCode(() => rules.deleteRuleSet(env.s, "rs_base"), "conflict");
    // Built-in sets can go back to how Brimtail wrote them.
    rules.saveRuleSet(env.s, { ...rules.getRuleSet(env.s, "rs_web"), sections: [{ title: "Only", body: "x" }] });
    expect(rules.resetRuleSet(env.s, "rs_web").sections.map((x) => x.key)).toEqual(["web_code", "web_ui", "web_test"]);
    // Agents can't choose a project's set.
    expect(() => rules.setProjectRuleSet(env.s, seed.A.id, "rs_web", AGENT)).toThrow(/Only the user/);
  });
});
