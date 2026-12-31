// Semantic memory search with the real local model (skipped when its files aren't on this PC).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { MODEL, semanticStatus, syncProject, unload } from "../src/embeddings.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

const MODELS = path.join(process.env.LOCALAPPDATA ?? "", "BrimtailStudio", "models");
const haveModel = fs.existsSync(path.join(MODELS, MODEL, "model_quantized.onnx"));

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe.runIf(haveModel)("semantic memory search (real model)", () => {
  beforeAll(() => (process.env.BRIMTAIL_MODELS_DIR = MODELS));
  afterAll(async () => {
    delete process.env.BRIMTAIL_MODELS_DIR;
    await unload();
  });

  it("finds a memory by meaning, labels it, and never looks at another project", async () => {
    const seed = seedTwoProjects(env.s);
    const handoff = call(env.s, seed.aCodex, "memory_create", {
      title: "Handoff rule",
      content: "When an agent drops under its handoff point it saves a checkpoint and gives its started tasks to the other agent.",
      category: "architecture_decision",
    }).memory;
    call(env.s, seed.aCodex, "memory_create", { title: "Tip calculator theme", content: "The tip calculator supports dark mode and a custom tip box.", category: "architecture_decision" });
    // Project B has a memory with the same meaning: it must never show up in A's search.
    const other = call(env.s, seed.bClaude, "memory_create", { title: "B handoff", content: "An agent low on usage checkpoints and passes its work to the other agent.", category: "architecture_decision" }).memory;

    const hits = (await call(env.s, seed.aClaude, "memory_search", { query: "how is work passed on when an agent is running out of its plan limits?" })) as any[];
    expect(hits[0]).toMatchObject({ id: handoff.id, match: "meaning" }); // no shared key words, still first
    expect(hits.some((h) => h.id === other.id)).toBe(false);
    expect(hits.some((h) => h.title === "Tip calculator theme")).toBe(false); // unrelated: below the meaning threshold

    // Words still work, and a memory both find is marked "both".
    const both = (await call(env.s, seed.aClaude, "memory_search", { query: "handoff checkpoint" })) as any[];
    expect(both[0]).toMatchObject({ id: handoff.id, match: "both" });
    // Exact searches stay exact.
    const exact = call(env.s, seed.aClaude, "memory_search", { query: '"dark mode"' }) as any[];
    expect(exact.map((h) => h.title)).toEqual(["Tip calculator theme"]);
  }, 60_000);

  it("keeps fingerprints current: redone when a memory changes, gone when it's deleted", async () => {
    const seed = seedTwoProjects(env.s);
    const m = call(env.s, seed.aCodex, "memory_create", { title: "Port", content: "The preview runs on port 8000.", category: "architecture_decision" }).memory;
    expect(await syncProject(env.s, seed.A.id)).toBe(1);
    expect(await syncProject(env.s, seed.A.id)).toBe(0); // nothing changed: nothing redone
    call(env.s, seed.aCodex, "memory_update", { memory_id: m.id, content: "The preview runs on port 5173 now." });
    expect(await syncProject(env.s, seed.A.id)).toBe(1);
    expect(semanticStatus(env.s, seed.A.id)).toMatchObject({ available: true, total: 1, indexed: 1 });
    env.s.db.run("DELETE FROM memories WHERE id = ?", m.id);
    expect(env.s.db.get("SELECT 1 FROM memory_embeddings WHERE memory_id = ?", m.id)).toBeUndefined();
  }, 60_000);
});

describe("without the model", () => {
  it("search works by words exactly as before (and answers straight away)", () => {
    process.env.BRIMTAIL_SEMANTIC = "off";
    try {
      const seed = seedTwoProjects(env.s);
      call(env.s, seed.aCodex, "memory_create", { title: "Port", content: "The preview runs on port 8000.", category: "architecture_decision" });
      const r = call(env.s, seed.aClaude, "memory_search", { query: "preview port" });
      expect(r).not.toBeInstanceOf(Promise);
      expect((r as any[])[0]).toMatchObject({ title: "Port", match: "words" });
      expect(semanticStatus(env.s, seed.A.id).available).toBe(false);
    } finally {
      delete process.env.BRIMTAIL_SEMANTIC;
    }
  });
});
