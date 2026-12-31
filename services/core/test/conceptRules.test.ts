import { expect, it } from "vitest";
import { toolList } from "../src/agentApi.js";
import { getRuleSet } from "../src/domains/ruleSets.js";
import { makeStudio } from "./helpers.js";

it("keeps independent work moving during concept approval", () => {
  const env = makeStudio();
  try {
    const body = getRuleSet(env.s, "rs_base").sections.find(x => x.key === "teamwork")!.body;
    const tool = toolList().find(t => t.name === "concept_request_approval")!;
    for (const text of [body, tool.description]) {
      expect(text).toContain("Only work that depends on the look");
      expect(text).toContain("independent work in parallel");
      expect(text).not.toContain("build only after");
    }
  } finally {
    env.cleanup();
  }
});

/** The teamwork text as it was before the rules about work both agents did. */
const beforeShared = (body: string) => body
  .replace(/^- A task you both worked on .*\n/m, "")
  .replace("agent_request_review then waits for it when it's back within a few hours, and otherwise goes to the user (Brimtail tells you which).", "agent_request_review then goes to the user, who answers in Team, Your decisions, or with the Approve / Request changes buttons on the task.");

it("brings the rules about shared work to saved, unedited rules", () => {
  const env = makeStudio();
  try {
    const base = getRuleSet(env.s, "rs_base");
    const get = (key: string, from = base) => from.sections.find(x => x.key === key)!;
    const now = { teamwork: get("teamwork").body, work: get("work").body };
    get("teamwork").body = beforeShared(now.teamwork);
    get("work").body = now.work.replace("Never approve a task that's yours. You both worked on it? Both check all of it: two yeses pass it, a no means its owner fixes it.", "Never approve your own work.")
      .replace(" A recorded full test run newer than the last edit still counts, whoever ran it: don't run the full suite again, run only the tests that matter for this change.", "");
    env.s.db.run("UPDATE rule_sets SET sections = ? WHERE id = 'rs_base'", JSON.stringify(base.sections));
    env.s.db.run("DELETE FROM rule_set_upgrades WHERE id LIKE '2026-12-29-shared-%'");
    const reopened = getRuleSet(new Proxy(env.s, {}), "rs_base");
    expect(get("teamwork", reopened).body).toBe(now.teamwork);
    expect(get("work", reopened).body).toBe(now.work);
  } finally {
    env.cleanup();
  }
});

it.each(["", " Custom instructions."])("upgrades only untouched teamwork rules (suffix %j)", suffix => {
  const env = makeStudio();
  try {
    const base = getRuleSet(env.s, "rs_base");
    const section = base.sections.find(x => x.key === "teamwork")!;
    const current = section.body;
    section.body = beforeShared(current).replace(/^.*concept_request_approval.*$/m,
      "- A look the user described (models, art, UI): the agent with image generation makes concept images and asks with concept_request_approval; build only after the user says Looks good.") + suffix;
    env.s.db.run("UPDATE rule_sets SET sections = ? WHERE id = 'rs_base'", JSON.stringify(base.sections));
    env.s.db.run("DELETE FROM rule_set_upgrades WHERE id = '2026-12-29-concept-scope'");
    // Simulate a fresh studio opening the same temporary database.
    const reopened = getRuleSet(new Proxy(env.s, {}), "rs_base");
    expect(reopened.sections.find(x => x.key === "teamwork")!.body).toBe(suffix ? section.body : current);
  } finally {
    env.cleanup();
  }
});
