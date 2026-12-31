// Restoring with "also delete": a file goes only when the safety copy really holds it, and the number
// shown beforehand is the number that is deleted.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createProject } from "../src/domains/projects.js";
import { compareSnapshots, createSnapshot, deletePreview, LIMITS, restoreSnapshot } from "../src/domains/snapshots.js";
import { createTask } from "../src/domains/tasks.js";
import { answerUndo, askUndo } from "../src/domains/undoWork.js";
import { USER } from "../src/studio.js";
import { makeStudio } from "./helpers.js";

const NORMAL = { ...LIMITS };
let env: ReturnType<typeof makeStudio>;
let root: string;
let pid: string;
const at = (f: string) => path.join(root, f);
const write = (f: string, text: string) => fs.writeFileSync(at(f), text);
const there = (f: string) => fs.existsSync(at(f));

beforeEach(() => {
  env = makeStudio();
  root = fs.mkdtempSync(path.join(env.dir, "proj-"));
  pid = createProject(env.s, { name: "Sample", root_path: root }).id;
  write("kept.txt", "one");
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(LIMITS, NORMAL);
  env.cleanup();
});

it("keeps a new file that is too big for the safety copy, and says why", () => {
  const snap = createSnapshot(env.s, pid);
  LIMITS.fileBytes = 100;
  write("small.txt", "new");
  write("big.bin", "x".repeat(200));
  const r = restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true });
  expect(r.removed).toEqual(["small.txt"]);
  expect(r.skipped).toEqual([{ path: "big.bin", reason: "larger than 50 MB" }]);
  expect(fs.readFileSync(at("big.bin"), "utf8")).toHaveLength(200);
  // What was deleted can really be brought back.
  restoreSnapshot(env.s, pid, r.safety_snapshot, { files: ["small.txt"] });
  expect(fs.readFileSync(at("small.txt"), "utf8")).toBe("new");
});

it("never overwrites a file the safety copy couldn't hold, and says why", () => {
  write("grown.bin", "small");
  write("text.txt", "old");
  const snap = createSnapshot(env.s, pid);
  LIMITS.fileBytes = 100;
  write("grown.bin", "x".repeat(200));
  write("text.txt", "new");
  for (const files of ["all", ["grown.bin", "text.txt"]] as const) {
    write("text.txt", "new");
    const r = restoreSnapshot(env.s, pid, snap.id, { files: files as any });
    expect(r.restored).toEqual(["text.txt"]);
    expect(r.skipped).toEqual([{ path: "grown.bin", reason: "the file there now is kept: larger than 50 MB" }]);
    expect(fs.readFileSync(at("grown.bin"), "utf8")).toHaveLength(200);
    expect(fs.readFileSync(at("text.txt"), "utf8")).toBe("old");
  }
  // Moved out of the way by the user: the old version comes back.
  fs.rmSync(at("grown.bin"));
  expect(restoreSnapshot(env.s, pid, snap.id, { files: ["grown.bin"] }).restored).toEqual(["grown.bin"]);
  expect(fs.readFileSync(at("grown.bin"), "utf8")).toBe("small");
});

it("doesn't overwrite a file that can't be read, and still restores the others", () => {
  write("busy.txt", "old");
  const snap = createSnapshot(env.s, pid);
  write("busy.txt", "newer text");
  write("kept.txt", "two!");
  unreadable("busy.txt");
  const r = restoreSnapshot(env.s, pid, snap.id, { files: "all" });
  expect(r.restored).toEqual(["kept.txt"]);
  expect(r.skipped).toEqual([{ path: "busy.txt", reason: "the file there now is kept: couldn't be read (in use?)" }]);
  vi.restoreAllMocks();
  expect(fs.readFileSync(at("busy.txt"), "utf8")).toBe("newer text");
});

it("doesn't put a damaged stored copy back", () => {
  const snap = createSnapshot(env.s, pid);
  const h = createHash("sha1").update("one").digest("hex");
  const find = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(d, e.name)) : e.name === h ? [path.join(d, e.name)] : []));
  const stored = find(env.dir);
  expect(stored).toHaveLength(1);
  fs.writeFileSync(stored[0], "bad");
  write("kept.txt", "my newer text");
  const r = restoreSnapshot(env.s, pid, snap.id, { files: "all" });
  expect(r.skipped).toEqual([{ path: "kept.txt", reason: "the stored copy is damaged" }]);
  expect(fs.readFileSync(at("kept.txt"), "utf8")).toBe("my newer text");
});

/** Makes one file unreadable, always or only the first few times it's read. */
function unreadable(file: string, times = Infinity) {
  const read = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((f: any, ...rest: any[]) => {
    if (f === at(file) && times-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return (read as any)(f, ...rest);
  }) as any);
}

it("keeps a new file that couldn't be read, also when only the safety copy missed it", () => {
  const snap = createSnapshot(env.s, pid);
  write("busy.txt", "new");
  unreadable("busy.txt");
  const skipped = [{ path: "busy.txt", reason: "couldn't be read (in use?)" }];
  expect(restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true })).toMatchObject({ removed: [], skipped });
  vi.restoreAllMocks();
  unreadable("busy.txt", 1);
  expect(restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true })).toMatchObject({ removed: [], skipped });
  expect(there("busy.txt")).toBe(true);
});

it("keeps a file that changed after the safety copy was made", () => {
  const snap = createSnapshot(env.s, pid);
  write("new.txt", "first");
  const read = fs.readFileSync;
  let reads = 0;
  vi.spyOn(fs, "readFileSync").mockImplementation(((f: any, ...rest: any[]) => {
    if (f === at("new.txt") && ++reads === 2) fs.writeFileSync(f, "second"); // right after the copy
    return (read as any)(f, ...rest);
  }) as any);
  const r = restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true });
  expect(r).toMatchObject({ removed: [], skipped: [{ path: "new.txt", reason: "changed after the safety copy was made" }] });
  expect(there("new.txt")).toBe(true);
});

it("keeps what lies past the file limit, and says so", () => {
  const snap = createSnapshot(env.s, pid);
  const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
  for (const f of names) write(f, f);
  LIMITS.files = 2;
  const r = restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true });
  expect(r.skipped).toEqual([{ path: "(rest of the folder)", reason: "more than 2 files; the rest is kept" }]);
  expect(r.removed.length).toBeLessThanOrEqual(2);
  const left = names.filter(there);
  expect(left).toHaveLength(4 - r.removed.length);
  // Asked for by name and not reached: named in the answer, never silently left out.
  LIMITS.files = 0;
  const named = restoreSnapshot(env.s, pid, snap.id, { files: [], remove: left });
  expect(named.removed).toEqual([]);
  expect(named.skipped.map((x) => x.path).sort()).toEqual(left);
});

it("undoing a cancelled task follows the same rule and says what it really did", () => {
  const snap = createSnapshot(env.s, pid);
  const t = createTask(env.s, pid, { title: "Sample task", assigned_agent: "codex" });
  write("kept.txt", "changed");
  write("small.txt", "new");
  write("big.bin", "x".repeat(200));
  askUndo(env.s, pid, { task_id: t.id, agent: "codex", managed: true, started: true, files: ["kept.txt", "small.txt", "big.bin"], snapshot: snap.id });
  LIMITS.fileBytes = 100;
  const { said } = answerUndo(env.s, pid, t.id, true, USER);
  expect(there("big.bin")).toBe(true);
  expect(there("small.txt")).toBe(false);
  expect(said).toContain("before it: kept.txt, small.txt (removed).");
  expect(said).toContain("Not undone: big.bin (larger than 50 MB).");
});

it("the number shown is the number deleted, whatever is locked, too big or compared", () => {
  const snap = createSnapshot(env.s, pid);
  write("gone-again.txt", "x");
  const later = createSnapshot(env.s, pid);
  fs.rmSync(at("gone-again.txt"));
  LIMITS.fileBytes = 100;
  for (const f of ["n1.txt", "n2.txt", "held.txt"]) write(f, f);
  write("big.bin", "x".repeat(200));
  env.s.db.run("INSERT INTO file_locks (id, project_id, path, agent, created_at) VALUES ('lck_1', ?, 'held.txt', 'codex', ?)", pid, new Date().toISOString());
  // Compared with the later snapshot one file is new; a restore works on the folder and deletes two others.
  expect(compareSnapshots(env.s, pid, snap.id, later.id).added).toEqual(["gone-again.txt"]);
  const before = fs.readdirSync(root).length;
  const shown = deletePreview(env.s, pid, snap.id);
  expect(fs.readdirSync(root)).toHaveLength(before); // looking changes nothing
  expect(shown.remove).toEqual(["n1.txt", "n2.txt"]);
  const r = restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true });
  expect(r.removed).toEqual(shown.remove);
  expect(r.skipped).toEqual(shown.keep);
});

/** Where the only stored copy with this text lives. */
function stored(text: string) {
  const h = createHash("sha1").update(text).digest("hex");
  return path.join(env.s.dataDir, "snapshots", pid, "blobs", h.slice(0, 2), h);
}

it.each([["cut off", "ne"], ["damaged at the same size", "xxxxxxxx"]])("a stored copy that is %s is made whole before the file is deleted", (_name, bad) => {
  const snap = createSnapshot(env.s, pid);
  write("new.txt", "new text");
  createSnapshot(env.s, pid);
  fs.writeFileSync(stored("new text"), bad);
  expect(deletePreview(env.s, pid, snap.id).remove).toEqual(["new.txt"]);
  const r = restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true });
  expect(r).toMatchObject({ removed: ["new.txt"], skipped: [] });
  restoreSnapshot(env.s, pid, r.safety_snapshot, { files: ["new.txt"] });
  expect(fs.readFileSync(at("new.txt"), "utf8")).toBe("new text");
});

it("keeps the file when its damaged copy can't be made whole", () => {
  const snap = createSnapshot(env.s, pid);
  write("new.txt", "new text");
  createSnapshot(env.s, pid);
  const copy = stored("new text");
  fs.writeFileSync(copy, "xxxxxxxx");
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === copy) throw Object.assign(new Error("denied"), { code: "EPERM" });
    rename(from, to);
  });
  const r = restoreSnapshot(env.s, pid, snap.id, { files: [], remove_new: true });
  expect(r).toMatchObject({ removed: [], skipped: [{ path: "new.txt", reason: "its safety copy is damaged" }] });
  expect(fs.readFileSync(at("new.txt"), "utf8")).toBe("new text");
});
