// Fix 7: everyday words like "idle" or "pose a question" don't file a lesson under Animation.
import { expect, it } from "vitest";
import { inferSkill } from "../src/domains/learning.js";

it("doesn't call a final-summary lesson animation", () => {
  expect(inferSkill("Final summary to the user must end with a Not checked line. Then report idle; don't pose it as tested.")).not.toBe("animation");
  expect(inferSkill("Make the idle loop and walk cycle")).toBe("animation");
});
