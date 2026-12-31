import { expect, it } from "vitest";
import { medianMinutes } from "../src/domains/analytics.js";

it("uses the two middle durations for even samples and rounds once", () => {
  expect(medianMinutes([])).toBeNull();
  expect(medianMinutes([1, 3])).toBe(2);
  expect(medianMinutes([1, 2, 5, 100])).toBe(4);
  expect(medianMinutes([1, 3, 100])).toBe(3);
});
