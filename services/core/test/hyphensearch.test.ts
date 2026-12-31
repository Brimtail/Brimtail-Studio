// Fix 12: one hyphenated word doesn't turn a whole sentence into an exact-text search.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemory, searchMemories } from "../src/domains/memories.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("search with symbols", () => {
  it("searches a sentence by words, and keeps single symbol words and quotes exact", () => {
    const { A } = seedTwoProjects(env.s);
    createMemory(env.s, A.id, { category: "documentation", title: "Known bugs",content: "These bugs are on the fix list and known. Key test_pk_1." }, { actor: "user", sessionId: null });
    const found = (q: string) => searchMemories(env.s, A.id, q).length;
    expect(found("fix-list known bugs")).toBe(1);
    expect(found("fix-list")).toBe(0); // that exact text isn't there
    expect(found("test_pk")).toBe(1);
    expect(found('"known bugs"')).toBe(0);
    expect(found('"bugs are"')).toBe(1);
  });
});
