import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { createMemory, setMemoryFlags, updateMemory } from "../src/domains/memories.js";
import { setSync, syncVault } from "../src/domains/vault.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

it("retains completed exports and moves when a later folder is blocked on every retry", () => {
  const env = makeStudio();
  try {
    const { s } = env;
    const { A } = seedTwoProjects(s);
    const dir = path.join(env.dir, "notes");
    fs.mkdirSync(dir);
    const { memory } = createMemory(s, A.id, { title: "Old", content: "Record", category: "documentation" });
    setSync(s, A.id, { dir, enabled: true });
    fs.writeFileSync(path.join(dir, "Blocked"), "existing file");
    createMemory(s, A.id, { title: "Later", path: "Blocked", content: "Unavailable", category: "documentation" });
    updateMemory(s, A.id, memory.id, { title: "Moved" });
    const normal = createMemory(s, A.id, { title: "Normal", content: "Available", category: "documentation" });
    // Pinned notes export first, regardless of timestamp ties.
    for (const id of [memory.id, normal.memory.id]) setMemoryFlags(s, A.id, id, { pinned: true });
    for (let i = 0; i < 3; i++) expect(() => syncVault(s, A.id)).toThrow();
    expect(fs.readdirSync(dir).sort()).toEqual(["Blocked", "Moved.md", "Normal.md"]);
  } finally {
    env.cleanup();
  }
});

it("preserves foreign files and reuses the alternate export until it too is replaced", () => {
  const env = makeStudio();
  try {
    const { s } = env;
    const { A } = seedTwoProjects(s);
    const dir = path.join(env.dir, "notes");
    fs.mkdirSync(dir);
    const { memory } = createMemory(s, A.id, { title: "Index", content: "First", category: "documentation" });
    const original = path.join(dir, "Index.md");
    const bytes = Buffer.from([255, 13, 10]);
    fs.writeFileSync(original, bytes);
    setSync(s, A.id, { dir, enabled: true });
    expect(fs.readFileSync(original)).toEqual(bytes);
    const alternate = path.join(dir, fs.readdirSync(dir).find(name => name !== "Index.md")!);
    updateMemory(s, A.id, memory.id, { content: "Second" });
    syncVault(s, A.id);
    expect(fs.readFileSync(original)).toEqual(bytes);
    expect(fs.readFileSync(alternate, "utf8")).toContain("Second");
    const replacement = `Reference to brimtail_id: ${memory.id}`;
    fs.writeFileSync(alternate, replacement);
    syncVault(s, A.id);
    expect(fs.readFileSync(alternate, "utf8")).toBe(replacement);
    expect(fs.readdirSync(dir)).toHaveLength(3);
    expect(syncVault(s, A.id)).toEqual({ written: 0, removed: 0 });
  } finally {
    env.cleanup();
  }
});
