import { expect, it } from "vitest";
import { stepPath } from "../apps/desktop/src/components/Charts.js";

it("the usage chart breaks its line where there was no reading", () => {
  const t0 = Date.parse("2026-12-11T00:00:00Z");
  const at = (h: number, v: number) => ({ t: new Date(t0 + h * 3_600_000).toISOString(), v });
  const x = (t: number) => (t - t0) / 3_600_000;
  expect(stepPath([at(0, 90), at(1, 80), at(100, 70)], x, (v) => v, t0 + 200 * 3_600_000, 5 * 3_600_000)).toBe("M0,90H1V80H6M100,70H105");
  expect(stepPath([at(0, 90)], x, (v) => v, t0 + 2 * 3_600_000, 5 * 3_600_000)).toBe("M0,90H2");
});
