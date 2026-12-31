import { expect, it } from "vitest";
import { DEFAULT_RULE_SETS, RULE_UPGRADES } from "../src/ruleDefaults.js";

it("keeps independent review while avoiding duplicate checks on unchanged work", () => {
  const work = DEFAULT_RULE_SETS.find(s => s.id === "rs_base")!.sections.find(s => s.key === "work")!.body;
  expect(work).toContain("verify each criterion yourself");
  expect(work).toContain("reuse your own results");
  expect(work).toContain("rerun affected checks");
  expect(work).toContain("duplicate screenshots");
  expect(RULE_UPGRADES).toContainEqual(expect.objectContaining({
    set: "rs_base", key: "work", replaces: ["978883f151e3bc9b13f1bd86583f489b7000aa71"],
  }));
});
