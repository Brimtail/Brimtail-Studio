// Locked notes and Time Machine: a restore never touches a locked note, and locking one takes its
// readable text out of the snapshots made before.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { lockMemory, readLockedMemory, unlockMemory } from "../src/domains/lockedNotes.js";
import { createMemory, updateMemory } from "../src/domains/memories.js";
import { createProject } from "../src/domains/projects.js";
import { createSnapshot, restoreSnapshot } from "../src/domains/snapshots.js";
import { createTask } from "../src/domains/tasks.js";
import { USER } from "../src/studio.js";
import { makeStudio } from "./helpers.js";

const SECRET = "the readable secret";
const PASS = "pass1234";
let env: ReturnType<typeof makeStudio>;
let pid: string;
let note: string;
let other: string;

const project = (name: string) => createProject(env.s, { name, root_path: fs.mkdtempSync(path.join(env.dir, "proj-")) }).id;
const memory = (p: string, title: string, content: string) => createMemory(env.s, p, { title, content, category: "documentation" }).memory.id;
const listFile = (p: string, id: string) => path.join(env.s.dataDir, "snapshots", p, `${id}.json`);
const raw = (p: string, id: string) => fs.readFileSync(listFile(p, id), "utf8");
const row = (id: string) => env.s.db.get<any>("SELECT * FROM memories WHERE id = ?", id);
const history = (id: string) => env.s.db.all<any>("SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY revision", id);

beforeEach(() => {
  env = makeStudio();
  pid = project("Sample");
  fs.writeFileSync(path.join(env.s.db.get<any>("SELECT root_path r FROM projects WHERE id = ?", pid).r, "kept.txt"), "one");
  createTask(env.s, pid, { title: "Sample task", assigned_agent: "codex" });
  note = memory(pid, "Private note", SECRET);
  other = memory(pid, "Other note", "other text");
});
afterEach(() => {
  vi.restoreAllMocks();
  env.cleanup();
});

it("a restore leaves a locked note and its history alone, and still restores the others", () => {
  const snap = createSnapshot(env.s, pid);
  const old = raw(pid, snap.id);
  lockMemory(env.s, pid, note, PASS, USER);
  updateMemory(env.s, pid, other, { content: "changed" });
  fs.writeFileSync(listFile(pid, snap.id), old); // as a snapshot from before this fix: the text is still in it
  const [was, revs] = [row(note), history(note)];
  expect(restoreSnapshot(env.s, pid, snap.id, { memories: true }).memories_restored).toBe(1);
  expect(row(note)).toEqual(was);
  expect(history(note)).toEqual(revs);
  expect(JSON.stringify(history(note))).not.toContain(SECRET);
  expect(readLockedMemory(env.s, pid, note, PASS, USER).content).toBe(SECRET);
  expect(row(other).content).toBe("other text");
});

it("a note unlocked since the snapshot keeps its readable text", () => {
  lockMemory(env.s, pid, note, PASS, USER);
  const snap = createSnapshot(env.s, pid);
  unlockMemory(env.s, pid, note, PASS, USER);
  restoreSnapshot(env.s, pid, snap.id, { memories: true });
  expect(row(note).content).toBe(SECRET);
});

it("locking takes the note out of every older snapshot of this project and nothing else", () => {
  const a = createSnapshot(env.s, pid);
  updateMemory(env.s, pid, note, { content: `${SECRET}, second version` });
  const b = createSnapshot(env.s, pid);
  const before = [a, b].map((x) => JSON.parse(raw(pid, x.id)));
  const pid2 = project("Second");
  memory(pid2, "Same words", SECRET);
  const c = createSnapshot(env.s, pid2);
  const theirs = raw(pid2, c.id);

  lockMemory(env.s, pid, note, PASS, USER);
  [a, b].forEach((x, i) => {
    expect(raw(pid, x.id)).not.toContain(SECRET);
    expect(JSON.parse(raw(pid, x.id))).toEqual({ ...before[i], memories: before[i].memories.filter((m: any) => m.id !== note) });
    expect(before[i].tasks).toHaveLength(1);
    expect(Object.keys(before[i].files)).toEqual(["kept.txt"]);
  });
  expect(raw(pid2, c.id)).toBe(theirs);
});

it.each(["is damaged", "can't be replaced", "has a leftover copy that can't be removed"])("when one snapshot %s it says so, doesn't lock and leaves every snapshot as it was", (how) => {
  const ids = ["First", "Second", "Third"].map((label) => createSnapshot(env.s, pid, { label }).id);
  // The last one in the folder, so the others have had their turn when it fails.
  const bad = [...ids].sort().at(-1)!;
  const label = env.s.db.get<any>("SELECT label FROM snapshots WHERE id = ?", bad).label;
  if (how === "is damaged") fs.writeFileSync(listFile(pid, bad), raw(pid, bad).slice(0, -5));
  else if (how.startsWith("has a leftover")) {
    const rm = fs.rmSync;
    fs.writeFileSync(`${listFile(pid, bad)}.tmp`, raw(pid, bad)); // as left by a run that was cut off
    vi.spyOn(fs, "rmSync").mockImplementation((f, o) => {
      if (f === `${listFile(pid, bad)}.tmp`) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      rm(f, o);
    });
  } else {
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === listFile(pid, bad)) throw Object.assign(new Error("denied"), { code: "EPERM" });
      rename(from, to);
    });
  }
  const before = ids.map((id) => raw(pid, id));
  expect(() => lockMemory(env.s, pid, note, PASS, USER)).toThrow(new RegExp(`wasn't locked.*"${label}"`));
  expect(ids.map((id) => raw(pid, id))).toEqual(before);
  expect(fs.readdirSync(path.dirname(listFile(pid, bad))).filter((f) => f.endsWith(".tmp"))).toEqual(how.startsWith("has a leftover") ? [`${bad}.json.tmp`] : []);
  expect(row(note)).toMatchObject({ locked: 0, content: SECRET });
  expect(history(note)[0].content).toBe(SECRET);
  if (how === "is damaged") return;
  // Once the cause is gone, trying again locks it and leaves nothing readable, leftovers included.
  vi.restoreAllMocks();
  lockMemory(env.s, pid, note, PASS, USER);
  const dir = path.dirname(listFile(pid, bad));
  for (const f of fs.readdirSync(dir).filter((f) => f.includes(".json"))) expect(fs.readFileSync(path.join(dir, f), "utf8")).not.toContain(SECRET);
});
