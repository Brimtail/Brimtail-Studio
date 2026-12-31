import { expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { SYSTEM } from "../src/studio.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

it("searches the displayed target before pagination and preserves actor and project scope", () => {
  const { s, cleanup } = makeStudio();
  try {
    const { A, B } = seedTwoProjects(s);
    const target = { type: "task", id: "abc_12%" };
    s.log(SYSTEM, A.id, "old", target);
    s.log(SYSTEM, A.id, "recent", target);
    s.log(SYSTEM, A.id, "other", { type: "task", id: "abcX123" });
    s.log(SYSTEM, B.id, "wrong project", target);
    s.log({ ...SYSTEM, actor: "user" }, A.id, "wrong actor", target);
    const page = (before_id?: number) => ADMIN["activity.list"](s, {
      project_id: A.id, actor: "system", query: "TASK:ABC_12%", before_id, limit: 1,
    }) as { action: string; id: number }[];
    const [latest] = page();
    expect(latest.action).toBe("recent");
    s.log(SYSTEM, A.id, "new arrival", target);
    const [older] = page(latest.id);
    expect(older.action).toBe("old");
    expect(page(older.id)).toEqual([]);
  } finally {
    cleanup();
  }
});
