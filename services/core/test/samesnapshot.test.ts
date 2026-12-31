// Fix 10: no new automatic snapshot when nothing changed.
import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createProject } from "../src/domains/projects.js";
import { compareSnapshots, createSnapshot, snapshotFileDiff } from "../src/domains/snapshots.js";
import { createTask } from "../src/domains/tasks.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

it("reuses the last snapshot for automatic ones, but sees same-size content changes", () => {
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  const p = createProject(env.s, { name: "Same", root_path: folder });
  const file = path.join(folder, "a.txt");
  // The modified time is held at one fixed value: an edit must be seen without its help.
  const fixed = new Date("2026-01-01T00:00:00Z");
  const write = (text: string) => {
    fs.writeFileSync(file, text);
    fs.utimesSync(file, fixed, fixed);
  };
  write("one");
  const snap = (kind: "auto" | "checkpoint" | "scheduled" | "manual") => createSnapshot(env.s, p.id, { kind }).id;
  const first = snap("auto");
  for (const kind of ["auto", "checkpoint", "scheduled"] as const) expect(snap(kind)).toBe(first);
  expect(snap("manual")).not.toBe(first);

  const before = snap("auto");
  write("two");
  expect(compareSnapshots(env.s, p.id, before).modified).toEqual(["a.txt"]);
  const changed = snap("auto");
  expect(changed).not.toBe(before);
  expect(snapshotFileDiff(env.s, p.id, changed, "a.txt", before)).toMatchObject({ added: 1, removed: 1 });

  createTask(env.s, p.id, { title: "New work", assigned_agent: "claude", acceptance_criteria: ["ok"] });
  expect(snap("auto")).not.toBe(changed);
});
