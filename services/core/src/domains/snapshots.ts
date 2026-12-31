// Time Machine (L1): checkpoints without git.
// A snapshot = a manifest of every file in the project folder (path -> content hash) plus the
// project's task and memory state. File contents are stored once per distinct content in
//   <data folder>\snapshots\<project>\blobs\ab\abcdef...
// so repeated snapshots of an unchanged project cost almost nothing. Restoring always takes a
// "before restore" snapshot first, so newer work can be brought back. Tasks and memories created
// after the snapshot are never touched.
import { workerName } from "./workers.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Snapshot, SnapshotCompare, SnapshotKind } from "@brimtail/shared-types";
import { newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { compactDiff, diffLines } from "../textDiff.js";
import { getProject, updateProject } from "./projects.js";
import { safeResolve } from "./workspace.js";
import { normalizeLockPath } from "./locks.js";
import { isLockedText } from "./lockedNotes.js";

/** Folders never copied: dependencies, build output, version-control data. */
// .brimtail-artifacts holds copies agents keep for sharing; those are stored as artifacts already.
export const SKIP_DIRS = new Set(["node_modules", ".git", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next", ".cache", ".turbo", ".svelte-kit", "out", "coverage", ".brimtail-artifacts", ".brimtail-temp"]);

/** A throwaway browser profile (made by a browser test): thousands of files that aren't the project. */
const isBrowserProfile = (names: Set<string>) =>
  (names.has("Local State") && (names.has("Default") || names.has("Crashpad") || names.has("ShaderCache"))) || names.has("DevToolsActivePort") || (names.has("prefs.js") && names.has("places.sqlite"));
/** What a snapshot copies at most (an object, so a test can use small numbers). */
export const LIMITS = { fileBytes: 50 * 1024 * 1024, files: 20_000 };
const TOO_BIG = "larger than 50 MB";
const NOT_READ = "couldn't be read (in use?)";
const REST = "(rest of the folder)";

export interface TimeMachineSettings {
  /** Take a file snapshot whenever a checkpoint is saved (agents' checkpoint_save, handoffs). */
  auto_on_checkpoint: boolean;
  /** How many automatic/checkpoint/scheduled snapshots to keep (manual and before-restore ones are kept). */
  keep_auto: number;
}
export const DEFAULT_TM: TimeMachineSettings = { auto_on_checkpoint: true, keep_auto: 30 };

export function getTmSettings(s: Studio, projectId: string): TimeMachineSettings {
  return { ...DEFAULT_TM, ...((getProject(s, projectId).settings as any)?.time_machine ?? {}) };
}

export function updateTmSettings(s: Studio, projectId: string, patch: Partial<TimeMachineSettings>, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can change Time Machine settings");
  const p = getProject(s, projectId);
  const next = { ...getTmSettings(s, projectId), ...patch };
  if (!Number.isInteger(next.keep_auto) || next.keep_auto < 3 || next.keep_auto > 500) throw invalid("Keep between 3 and 500 automatic snapshots");
  next.auto_on_checkpoint = !!next.auto_on_checkpoint;
  updateProject(s, projectId, { settings: { ...p.settings, time_machine: next } }, a);
  s.emit({ topic: "snapshots", project_id: projectId });
  return next;
}

interface FileEntry {
  h: string;
  size: number;
  mtime: number;
  /** Change time: moves on every write, even when a tool puts the modified time back. 0 = don't trust. */
  ctime?: number;
}
interface Manifest {
  files: Record<string, FileEntry>;
  skipped: { path: string; reason: string }[];
  tasks: any[];
  memories: any[];
}

const base = (s: Studio, projectId: string) => path.join(s.dataDir, "snapshots", projectId);
const manifestFile = (s: Studio, projectId: string, id: string) => path.join(base(s, projectId), `${id}.json`);
const blobFile = (s: Studio, projectId: string, h: string) => path.join(base(s, projectId), "blobs", h.slice(0, 2), h);

const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

/** Whether a stored copy is there in full. Only its size: reading every copy each time would be slow. */
const hasBlob = (s: Studio, projectId: string, h: string, size: number) => fs.statSync(blobFile(s, projectId, h), { throwIfNoEntry: false })?.size === size;

/** Written beside it and then renamed, so a write that is cut off never leaves half a copy under the real name. */
function writeBlob(s: Studio, projectId: string, h: string, bytes: Buffer) {
  const f = blobFile(s, projectId, h);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, bytes);
  fs.renameSync(`${f}.tmp`, f);
}

function rootOf(s: Studio, projectId: string) {
  const p = getProject(s, projectId);
  if (!p.root_path) throw invalid("This project has no folder. Link one in Projects first.");
  if (!fs.existsSync(p.root_path)) throw invalid(`The project folder doesn't exist: ${p.root_path}`);
  return p.root_path;
}

const SKILLS_LIST = ".brimtail-skills.json";

/** Whether a file can be taken as unchanged without reading it. */
const untouched = (old: FileEntry, st: fs.Stats) => old.size === st.size && old.mtime === Math.floor(st.mtimeMs) && old.ctime === st.ctimeMs;
/** A change time only just set isn't kept: a second write in the same clock tick wouldn't move it. */
const settled = (st: fs.Stats) => (Date.now() - st.ctimeMs > 100 ? st.ctimeMs : 0);

/** Every file in the project folder (relative, forward slashes), skipping dependency/build folders. */
export function walkProject(root: string, onFile: (rel: string, abs: string, st: fs.Stats) => void, limit = LIMITS.files) {
  let n = 0;
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    // Skills Brimtail put there for the agents aren't the project's own files.
    let placed: string[] = [];
    if (/^\.(claude|agents|codex)\/skills$/.test(rel) && entries.some((e) => e.name === SKILLS_LIST)) {
      try {
        placed = [SKILLS_LIST, ...JSON.parse(fs.readFileSync(path.join(root, rel, SKILLS_LIST), "utf8"))];
      } catch {
        placed = [SKILLS_LIST];
      }
    }
    if (rel && isBrowserProfile(new Set(entries.map((e) => e.name)))) continue;
    for (const e of entries) {
      if (placed.includes(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(r);
      } else if (e.isFile()) {
        if (++n > limit) return false;
        const abs = path.join(root, r);
        try {
          onFile(r, abs, fs.statSync(abs));
        } catch {}
      }
    }
  }
  return true;
}

function readManifest(s: Studio, projectId: string, id: string): Manifest {
  try {
    const m: Manifest = JSON.parse(fs.readFileSync(manifestFile(s, projectId, id), "utf8"));
    // Older snapshots still list Brimtail's own skill lists: restoring those would leave skills half there.
    for (const f of Object.keys(m.files)) if (f.endsWith(`/${SKILLS_LIST}`)) delete m.files[f];
    return m;
  } catch {
    throw notFound("The snapshot's file list is missing");
  }
}

/**
 * Takes one memory out of every snapshot of this project, so a note that is being locked leaves no
 * readable copy behind. Files, tasks and the other memories in them stay exactly as they were. Goes by
 * what is in the folder, so a list left over from a cut-off run is cleaned too. All or nothing: when one
 * can't be cleaned it throws, and every list is as it was.
 */
export function forgetMemory(s: Studio, projectId: string, memoryId: string) {
  const dir = base(s, projectId);
  if (!fs.existsSync(dir)) return;
  const names = fs.readdirSync(dir);
  const todo: { f: string; old: Buffer }[] = [];
  const done: typeof todo = [];
  let name = "";
  try {
    // Copies left by a run that was cut off can hold readable text too: gone before anything is replaced.
    for (name of names) if (name.endsWith(".json.tmp")) fs.rmSync(path.join(dir, name), { force: true });
    // Then every new list is written beside the old one; only when all are there do they take its place.
    for (name of names) {
      if (!name.endsWith(".json")) continue;
      const f = path.join(dir, name);
      const old = fs.readFileSync(f);
      const m: Manifest = JSON.parse(old.toString("utf8"));
      const memories = m.memories.filter((x) => x.id !== memoryId);
      if (memories.length === m.memories.length) continue;
      todo.push({ f, old });
      fs.writeFileSync(`${f}.tmp`, JSON.stringify({ ...m, memories }));
    }
    for (const x of todo) {
      name = path.basename(x.f);
      fs.renameSync(`${x.f}.tmp`, x.f);
      done.push(x);
    }
  } catch {
    for (const x of done)
      try {
        fs.writeFileSync(x.f, x.old);
      } catch (e) {
        console.error("[core] snapshot list not put back:", x.f, e); // the others still are
      }
    const label = s.db.get<any>("SELECT label FROM snapshots WHERE id = ? AND project_id = ?", name.replace(/\.json(\.tmp)?$/, ""), projectId)?.label;
    throw conflict(`The note wasn't locked: its text couldn't be removed from the snapshot "${label ?? name}". Try again, or delete that snapshot in Time Machine first.`);
  } finally {
    // Only there after a failure. One that stays is removed next time; it must not change the outcome here.
    for (const x of todo)
      try {
        fs.rmSync(`${x.f}.tmp`, { force: true });
      } catch {}
  }
}

const rowToSnapshot = (r: any): Snapshot => ({ ...r });

export function listSnapshots(s: Studio, projectId: string): Snapshot[] {
  getProject(s, projectId);
  return s.db.all<any>("SELECT * FROM snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 500", projectId).map(rowToSnapshot);
}

export function getSnapshot(s: Studio, projectId: string, id: string): Snapshot {
  const r = s.db.get<any>("SELECT * FROM snapshots WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Snapshot");
  return rowToSnapshot(r);
}

function dbState(s: Studio, projectId: string) {
  return {
    tasks: s.db.all<any>(
      "SELECT id, title, status, assigned_agent, progress, progress_pct, acceptance_criteria, related_files, completed_at FROM tasks WHERE project_id = ?",
      projectId,
    ),
    memories: s.db.all<any>("SELECT id, title, content, category, verification, archived, pinned FROM memories WHERE project_id = ?", projectId),
  };
}

/**
 * What a restore writes back, to tell whether anything really changed: not timestamps, and not the
 * chats and journals Brimtail writes by itself all the time.
 */
function restorable(m: { tasks: any[]; memories: any[] }): string {
  return JSON.stringify([
    m.tasks.map((t) => [t.id, t.status, t.assigned_agent, t.progress, t.progress_pct, t.acceptance_criteria, t.completed_at]).sort(),
    m.memories
      .filter((x) => x.category !== "agent_communication" && !String(x.title).startsWith("Journal: "))
      .map((x) => [x.id, x.title, x.content, x.category, x.verification, x.archived])
      .sort(),
  ]);
}

/** Takes a snapshot of the project folder and its task/memory state. */
export function createSnapshot(
  s: Studio,
  projectId: string,
  input: { label?: string; kind?: SnapshotKind; checkpoint_id?: string | null } = {},
  a: Actx = USER,
): Snapshot {
  const root = rootOf(s, projectId);
  const kind = input.kind ?? "manual";
  // Reuse hashes from the newest snapshot for files that haven't been touched since.
  const prevRow = s.db.get<any>("SELECT id FROM snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", projectId);
  let prev: Record<string, FileEntry> = {};
  if (prevRow)
    try {
      prev = readManifest(s, projectId, prevRow.id).files;
    } catch {}
  const files: Record<string, FileEntry> = {};
  const skipped: Manifest["skipped"] = [];
  let total = 0;
  const complete = walkProject(root, (rel, abs, st) => {
    if (st.size > LIMITS.fileBytes) return void skipped.push({ path: rel, reason: TOO_BIG });
    const mtime = Math.floor(st.mtimeMs);
    const old = prev[rel];
    let h: string;
    if (old && untouched(old, st) && hasBlob(s, projectId, old.h, st.size)) h = old.h;
    else {
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(abs);
      } catch {
        return void skipped.push({ path: rel, reason: NOT_READ });
      }
      h = sha1(bytes);
      if (!hasBlob(s, projectId, h, bytes.length)) writeBlob(s, projectId, h, bytes);
    }
    files[rel] = { h, size: st.size, mtime, ctime: settled(st) };
    total += st.size;
  });
  if (!complete) skipped.push({ path: REST, reason: `more than ${LIMITS.files} files; the rest was not copied` });
  // An automatic snapshot with no file changed, and nothing a restore would put back differently:
  // the one that's there already says it all. (Ones you ask for, and the safety copy, are always taken.)
  if ((kind === "checkpoint" || kind === "auto" || kind === "scheduled") && prevRow && complete) {
    const same =
      Object.keys(files).length === Object.keys(prev).length &&
      Object.entries(files).every(([f, x]) => prev[f]?.h === x.h) &&
      restorable(dbState(s, projectId)) === restorable(readManifest(s, projectId, prevRow.id));
    if (same) return getSnapshot(s, projectId, prevRow.id);
  }
  const id = newId("snp");
  const manifest: Manifest = { files, skipped, ...dbState(s, projectId) };
  fs.mkdirSync(base(s, projectId), { recursive: true });
  fs.writeFileSync(manifestFile(s, projectId, id), JSON.stringify(manifest));
  const label = (input.label ?? "").trim().slice(0, 200) || (kind === "manual" ? "Manual snapshot" : kind === "before_restore" ? "Before restore" : kind === "scheduled" ? "Scheduled snapshot" : "Automatic snapshot");
  s.db.run(
    "INSERT INTO snapshots (id, project_id, label, kind, created_by, checkpoint_id, file_count, total_size, skipped, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    id, projectId, label, kind, a.actor, input.checkpoint_id ?? null, Object.keys(files).length, total, skipped.length, now(),
  );
  s.log(a, projectId, "snapshot.create", { type: "snapshot", id }, { kind, files: Object.keys(files).length, skipped: skipped.length });
  pruneSnapshots(s, projectId);
  s.emit({ topic: "snapshots", project_id: projectId });
  return getSnapshot(s, projectId, id);
}

/** Called after a checkpoint is saved: a file snapshot, if the project has a folder and it's switched on. Never throws. */
export function snapshotForCheckpoint(s: Studio, projectId: string, checkpointId: string, summary: string, a: Actx) {
  try {
    const p = getProject(s, projectId);
    if (!p.root_path || !fs.existsSync(p.root_path) || !getTmSettings(s, projectId).auto_on_checkpoint) return null;
    return createSnapshot(s, projectId, { kind: "checkpoint", label: summary.slice(0, 200), checkpoint_id: checkpointId }, a);
  } catch (e) {
    console.error("[core] checkpoint snapshot failed:", e);
    return null;
  }
}

/**
 * Which automatic snapshots go when there are more than `keep`: never the first one or the newest
 * ten; of the others, each time the one closest to its neighbours, so what stays is spread over the
 * project's whole life instead of only its last hour. Oldest first in, ids to drop out.
 */
export function thinOut(list: { id: string; at: number }[], keep: number): string[] {
  const left = [...list];
  const drop: string[] = [];
  const newest = Math.min(10, Math.max(1, keep - 2));
  while (left.length > keep) {
    let best = 1;
    for (let i = 1; i < left.length - newest; i++) if (left[i + 1].at - left[i - 1].at < left[best + 1].at - left[best - 1].at) best = i;
    drop.push(...left.splice(best, 1).map((x) => x.id));
  }
  return drop;
}

/** Keeps N automatic snapshots (see thinOut), then deletes file copies nothing refers to any more. */
function pruneSnapshots(s: Studio, projectId: string) {
  const keep = getTmSettings(s, projectId).keep_auto;
  const autos = s.db.all<any>("SELECT id, created_at FROM snapshots WHERE project_id = ? AND kind IN ('auto','checkpoint','scheduled') ORDER BY created_at, rowid", projectId);
  const drop = thinOut(autos.map((x) => ({ id: x.id as string, at: Date.parse(x.created_at) })), keep);
  if (!drop.length) return;
  for (const d of drop) {
    s.db.run("DELETE FROM snapshots WHERE id = ?", d);
    fs.rmSync(manifestFile(s, projectId, d), { force: true });
  }
  collectBlobs(s, projectId);
}

function collectBlobs(s: Studio, projectId: string) {
  const used = new Set<string>();
  for (const r of s.db.all<any>("SELECT id FROM snapshots WHERE project_id = ?", projectId)) {
    try {
      for (const f of Object.values(readManifest(s, projectId, r.id).files)) used.add(f.h);
    } catch {}
  }
  const blobs = path.join(base(s, projectId), "blobs");
  if (!fs.existsSync(blobs)) return;
  for (const d of fs.readdirSync(blobs)) for (const h of fs.readdirSync(path.join(blobs, d))) if (!used.has(h)) fs.rmSync(path.join(blobs, d, h), { force: true });
}

export function deleteSnapshot(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete snapshots");
  getSnapshot(s, projectId, id);
  s.db.run("DELETE FROM snapshots WHERE id = ?", id);
  fs.rmSync(manifestFile(s, projectId, id), { force: true });
  collectBlobs(s, projectId);
  s.log(a, projectId, "snapshot.delete", { type: "snapshot", id });
  s.emit({ topic: "snapshots", project_id: projectId });
  return { ok: true };
}

/** The current folder as a manifest-like map (hashing only what changed since the given manifest). */
function scanFolder(s: Studio, projectId: string, ref: Record<string, FileEntry>): Pick<Manifest, "files" | "skipped"> {
  const root = rootOf(s, projectId);
  const out: Record<string, FileEntry> = {};
  /** What a snapshot taken now couldn't copy, and why. */
  const skipped: Manifest["skipped"] = [];
  const complete = walkProject(root, (rel, abs, st) => {
    const mtime = Math.floor(st.mtimeMs);
    const old = ref[rel];
    if (old && untouched(old, st)) return void (out[rel] = old);
    if (st.size > LIMITS.fileBytes) {
      skipped.push({ path: rel, reason: TOO_BIG });
      return void (out[rel] = { h: `size:${st.size}:${mtime}`, size: st.size, mtime });
    }
    try {
      out[rel] = { h: createHash("sha1").update(fs.readFileSync(abs)).digest("hex"), size: st.size, mtime };
    } catch {
      skipped.push({ path: rel, reason: NOT_READ });
    }
  });
  if (!complete) skipped.push({ path: REST, reason: `more than ${LIMITS.files} files; the rest is kept` });
  return { files: out, skipped };
}

/** Whether an agent holds this file right now. */
function lockCheck(s: Studio, projectId: string) {
  const locked = new Set(s.db.all<any>("SELECT path FROM file_locks WHERE project_id = ? AND (expires_at IS NULL OR expires_at > ?)", projectId, now()).map((r) => r.path));
  return (rel: string) => {
    try {
      return locked.has(normalizeLockPath(rel));
    } catch {
      return false;
    }
  };
}

/**
 * The files that aren't in a snapshot: which ones "also delete" removes, and which it keeps and why
 * (no safety copy can be made of them, or an agent has them locked).
 */
function newFiles(m: Manifest, cur: Pick<Manifest, "files" | "skipped">, isLocked: (rel: string) => boolean) {
  const keep = cur.skipped.filter((x) => !m.files[x.path]);
  const uncopied = new Set(keep.map((x) => x.path));
  const remove: string[] = [];
  for (const rel of Object.keys(cur.files).sort()) {
    if (m.files[rel] || uncopied.has(rel)) continue;
    if (isLocked(rel)) keep.push({ path: rel, reason: "locked by an agent" });
    else remove.push(rel);
  }
  return { remove, keep };
}

/** What a restore with "also delete" would delete in the folder as it is now. Changes nothing. */
export function deletePreview(s: Studio, projectId: string, id: string) {
  getSnapshot(s, projectId, id);
  const m = readManifest(s, projectId, id);
  return newFiles(m, scanFolder(s, projectId, m.files), lockCheck(s, projectId));
}

const filesOf = (s: Studio, projectId: string, which: string, ref: Record<string, FileEntry> = {}) =>
  which === "current" ? scanFolder(s, projectId, ref).files : (getSnapshot(s, projectId, which), readManifest(s, projectId, which).files);

/** What changed from one snapshot to another (or to the folder as it is now: to = "current"). */
export function compareSnapshots(s: Studio, projectId: string, from: string, to = "current"): SnapshotCompare {
  const A = filesOf(s, projectId, from);
  const B = filesOf(s, projectId, to, A);
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  let unchanged = 0;
  for (const [p, f] of Object.entries(B)) {
    if (!A[p]) added.push(p);
    else if (A[p].h !== f.h) modified.push(p);
    else unchanged++;
  }
  for (const p of Object.keys(A)) if (!B[p]) removed.push(p);
  return { from, to, added: added.sort(), removed: removed.sort(), modified: modified.sort(), unchanged };
}

function blobText(s: Studio, projectId: string, e: FileEntry | undefined): { text: string; binary: boolean } {
  if (!e) return { text: "", binary: false };
  const f = blobFile(s, projectId, e.h);
  if (!fs.existsSync(f)) return { text: "", binary: true };
  const b = fs.readFileSync(f);
  return b.subarray(0, 8000).includes(0) ? { text: "", binary: true } : { text: b.toString("utf8"), binary: false };
}

function liveText(s: Studio, projectId: string, rel: string): { text: string; binary: boolean; exists: boolean } {
  const abs = safeResolve(rootOf(s, projectId), rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return { text: "", binary: false, exists: false };
  if (fs.statSync(abs).size > 2 * 1024 * 1024) return { text: "", binary: true, exists: true };
  const b = fs.readFileSync(abs);
  return { text: b.subarray(0, 8000).includes(0) ? "" : b.toString("utf8"), binary: b.subarray(0, 8000).includes(0), exists: true };
}

/** A line diff of one file between a snapshot and another snapshot or the current folder. */
export function snapshotFileDiff(s: Studio, projectId: string, from: string, rel: string, to = "current") {
  const A = readManifest(s, projectId, (getSnapshot(s, projectId, from), from)).files[rel];
  let b: { text: string; binary: boolean; exists: boolean };
  if (to === "current") b = liveText(s, projectId, rel);
  else {
    getSnapshot(s, projectId, to);
    const e = readManifest(s, projectId, to).files[rel];
    b = { ...blobText(s, projectId, e), exists: !!e };
  }
  const a = blobText(s, projectId, A);
  if (a.binary || b.binary) return { path: rel, binary: true, in_from: !!A, in_to: b.exists, lines: [], added: 0, removed: 0 };
  const d = diffLines(a.text, b.text);
  return { path: rel, binary: false, in_from: !!A, in_to: b.exists, lines: compactDiff(d), added: d.added, removed: d.removed, coarse: d.coarse };
}

/** The newest snapshot that has this file: used by the Live Workspace for "changes since the last snapshot". */
export function latestSnapshotId(s: Studio, projectId: string): string | null {
  return s.db.get<any>("SELECT id FROM snapshots WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", projectId)?.id ?? null;
}

/** Folders left empty by files we just removed go too (never the project folder, never one with anything in it). */
function removeEmptied(root: string, removed: string[]) {
  const dirs = new Set<string>();
  for (const rel of removed) for (let d = path.posix.dirname(rel.replace(/\\/g, "/")); d && d !== "." && d !== "/"; d = path.posix.dirname(d)) dirs.add(d);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(safeResolve(root, d)); // refuses when it isn't empty
    } catch {}
  }
}

/**
 * Why deleting or overwriting this file would lose it: the safety copy doesn't hold exactly what is there now. Null = it does.
 * The stored bytes are read too: a damaged copy is written again from the file, or the file stays.
 */
function noCopy(s: Studio, projectId: string, safety: Manifest, rel: string, abs: string): string | null {
  const copy = safety.files[rel];
  if (!copy) return safety.skipped.find((x) => x.path === rel)?.reason ?? "not in the safety copy";
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(abs);
  } catch {
    return NOT_READ;
  }
  if (sha1(bytes) !== copy.h) return "changed after the safety copy was made";
  const stored = () => {
    try {
      return sha1(fs.readFileSync(blobFile(s, projectId, copy.h))) === copy.h;
    } catch {
      return false;
    }
  };
  if (stored()) return null;
  try {
    writeBlob(s, projectId, copy.h, bytes);
  } catch {}
  return stored() ? null : "its safety copy is damaged";
}

/**
 * Restores from a snapshot (user only). A "before restore" snapshot is taken first, so nothing newer
 * is lost. files: which paths to bring back ("all" = every file in the snapshot). Files added since
 * the snapshot are only removed with remove_new. A file is removed or overwritten only when the
 * "before restore" snapshot really holds a copy of it. Files an agent has locked are skipped.
 */
export function restoreSnapshot(
  s: Studio,
  projectId: string,
  id: string,
  input: { files?: string[] | "all"; tasks?: boolean; memories?: boolean; remove_new?: boolean; /** Only these files that were added since. */ remove?: string[] },
  a: Actx = USER,
) {
  if (a.actor !== "user") throw forbidden("Only the user can restore a snapshot");
  getSnapshot(s, projectId, id);
  const m = readManifest(s, projectId, id);
  const root = rootOf(s, projectId);
  const wantFiles = input.files === "all" ? Object.keys(m.files) : input.files ?? [];
  if (!wantFiles.length && !input.tasks && !input.memories && !input.remove_new && !input.remove?.length) throw invalid("Choose what to restore: files, tasks or memories");
  for (const f of wantFiles) if (!m.files[f]) throw invalid(`${f} isn't in this snapshot`);
  const src = getSnapshot(s, projectId, id);
  const when = new Date(src.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const safety = createSnapshot(s, projectId, { kind: "before_restore", label: src.kind === "before_restore" ? `Before going back to the undo point from ${when}` : `Before restoring "${src.label}" (${when})` }, a);

  const isLocked = lockCheck(s, projectId);
  const copies = readManifest(s, projectId, safety.id);
  const restored: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const removed: string[] = [];
  const current = scanFolder(s, projectId, m.files);
  const changed = new Set(Object.keys(m.files).filter((f) => current.files[f]?.h !== m.files[f].h));
  for (const rel of wantFiles) {
    if (input.files === "all" && !changed.has(rel)) continue; // already identical
    if (isLocked(rel)) {
      skipped.push({ path: rel, reason: "locked by an agent" });
      continue;
    }
    const src = blobFile(s, projectId, m.files[rel].h);
    if (!fs.existsSync(src)) {
      skipped.push({ path: rel, reason: "the stored copy is missing" });
      continue;
    }
    const bytes = fs.readFileSync(src);
    if (sha1(bytes) !== m.files[rel].h) {
      skipped.push({ path: rel, reason: "the stored copy is damaged" });
      continue;
    }
    const dst = safeResolve(root, rel);
    // What is there now goes only when the "before restore" snapshot really holds it.
    const why = fs.existsSync(dst) ? noCopy(s, projectId, copies, rel, dst) : null;
    if (why) {
      skipped.push({ path: rel, reason: `the file there now is kept: ${why}` });
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, bytes);
    restored.push(rel);
  }
  if (input.remove_new || input.remove?.length) {
    const plan = newFiles(m, current, isLocked);
    const asked = (rel: string) => input.remove_new || input.remove!.includes(rel);
    skipped.push(...plan.keep.filter((x) => asked(x.path)));
    if (!input.remove_new) {
      // Asked for by name, but not seen in the folder scan (it stops at the file limit): kept too.
      const seen = new Set([...plan.remove, ...plan.keep.map((x) => x.path)]);
      for (const rel of input.remove!) if (!seen.has(rel) && !m.files[rel] && fs.existsSync(safeResolve(root, rel))) skipped.push({ path: rel, reason: "not in the safety copy (too many files)" });
    }
    for (const rel of plan.remove.filter(asked)) {
      const why = noCopy(s, projectId, copies, rel, safeResolve(root, rel));
      if (why) {
        skipped.push({ path: rel, reason: why });
        continue;
      }
      fs.rmSync(safeResolve(root, rel), { force: true });
      removed.push(rel);
    }
    removeEmptied(root, removed);
  }

  let tasksRestored = 0;
  let memoriesRestored = 0;
  const t = now();
  s.db.tx(() => {
    if (input.tasks)
      for (const old of m.tasks) {
        const cur = s.db.get<any>("SELECT status, assigned_agent, progress, progress_pct, acceptance_criteria, completed_at FROM tasks WHERE id = ? AND project_id = ?", old.id, projectId);
        if (!cur) continue; // deleted since: not recreated
        if (cur.status === old.status && cur.assigned_agent === old.assigned_agent && cur.progress === old.progress && cur.acceptance_criteria === old.acceptance_criteria) continue;
        s.db.run(
          "UPDATE tasks SET status = ?, assigned_agent = ?, progress = ?, progress_pct = ?, acceptance_criteria = ?, completed_at = ?, updated_at = ? WHERE id = ? AND project_id = ?",
          old.status, old.assigned_agent, old.progress, old.progress_pct, old.acceptance_criteria, old.completed_at, t, old.id, projectId,
        );
        s.db.run(
          "INSERT INTO task_events (id, task_id, project_id, kind, actor, session_id, details, created_at) VALUES (?,?,?,?,?,?,?,?)",
          newId("tev"), old.id, projectId, "restored", a.actor, null, JSON.stringify({ snapshot: id, from: cur.status, to: old.status }), t,
        );
        tasksRestored++;
      }
    if (input.memories)
      for (const old of m.memories) {
        const cur = s.db.get<any>("SELECT title, content, category, verification, archived, locked FROM memories WHERE id = ? AND project_id = ?", old.id, projectId);
        if (!cur) continue;
        // A locked note is never touched. One unlocked since keeps its text: the snapshot only has it encrypted.
        if (cur.locked || isLockedText(old.content)) continue;
        if (cur.title === old.title && cur.content === old.content && cur.archived === old.archived && cur.verification === old.verification) continue;
        s.db.run(
          "UPDATE memories SET title = ?, content = ?, category = ?, verification = ?, archived = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND project_id = ?",
          old.title, old.content, old.category, old.verification, old.archived, t, old.id, projectId,
        );
        const r = s.db.get<any>("SELECT * FROM memories WHERE id = ?", old.id);
        s.db.run(
          "INSERT INTO memory_revisions (id, memory_id, project_id, revision, title, content, category, tags, verification, changed_by, changed_by_session_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          newId("mrv"), old.id, projectId, r.revision, r.title, r.content, r.category, r.tags, r.verification, a.actor, null, t,
        );
        memoriesRestored++;
      }
  });
  s.log(a, projectId, "snapshot.restore", { type: "snapshot", id }, { files: restored.length, removed: removed.length, skipped: skipped.length, tasks: tasksRestored, memories: memoriesRestored, safety: safety.id });
  s.emit({ topic: "snapshots", project_id: projectId });
  if (tasksRestored) s.emit({ topic: "tasks", project_id: projectId });
  if (memoriesRestored) s.emit({ topic: "memories", project_id: projectId });
  return { safety_snapshot: safety.id, restored, removed, skipped, tasks_restored: tasksRestored, memories_restored: memoriesRestored };
}

/** Copies a snapshot's files into a new folder next to the project (the non-git "branch from here"). */
export function exportSnapshot(s: Studio, projectId: string, id: string, folderName: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can copy a snapshot to a folder");
  const snap = getSnapshot(s, projectId, id);
  if (!/^[\w][\w .-]{0,80}$/.test(folderName)) throw invalid("Folder name: letters, numbers, spaces, dots and dashes");
  const root = rootOf(s, projectId);
  const dest = path.join(path.dirname(root), folderName);
  if (fs.existsSync(dest)) throw conflict(`That folder already exists: ${dest}`);
  const m = readManifest(s, projectId, id);
  let copied = 0;
  for (const [rel, e] of Object.entries(m.files)) {
    const src = blobFile(s, projectId, e.h);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dest, rel);
    if (path.relative(dest, dst).startsWith("..")) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied++;
  }
  s.log(a, projectId, "snapshot.export", { type: "snapshot", id }, { dest, files: copied, label: snap.label });
  return { path: dest, files: copied };
}

/** Snapshot details for the UI: the files list (capped) and what state it holds. */
export function snapshotDetail(s: Studio, projectId: string, id: string) {
  const snap = getSnapshot(s, projectId, id);
  const m = readManifest(s, projectId, id);
  return {
    snapshot: snap,
    files: Object.entries(m.files).slice(0, 5000).map(([p, f]) => ({ path: p, size: f.size })),
    skipped: m.skipped,
    tasks: m.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, assigned_agent: t.assigned_agent })),
    memory_count: m.memories.length,
  };
}



/**
 * Live Workspace (L2): the most recently modified files in the folder and what changed since the
 * newest snapshot. Change detection checks size and file times first and only hashes touched files.
 */
export function liveChanges(s: Studio, projectId: string, limit = 40) {
  const root = rootOf(s, projectId);
  const recent: { path: string; mtime: number; size: number }[] = [];
  walkProject(root, (rel, _abs, st) => {
    recent.push({ path: rel, mtime: st.mtimeMs, size: st.size });
  });
  recent.sort((a, b) => b.mtime - a.mtime);
  const latest = latestSnapshotId(s, projectId);
  const cmp = latest ? compareSnapshots(s, projectId, latest, "current") : null;
  const added = new Set(cmp?.added ?? []);
  const modified = new Set(cmp?.modified ?? []);
  const locks = s.db.all<any>("SELECT path, display_path, agent, session_id, reason, created_at FROM file_locks WHERE project_id = ? AND (expires_at IS NULL OR expires_at > ?)", projectId, now());
  const lockOf = (rel: string) => {
    try {
      const p = normalizeLockPath(rel);
      return locks.find((l) => l.path === p) ?? null;
    } catch {
      return null;
    }
  };
  return {
    snapshot: latest ? getSnapshot(s, projectId, latest) : null,
    since_snapshot: cmp ? { added: cmp.added.slice(0, 300), modified: cmp.modified.slice(0, 300), removed: cmp.removed.slice(0, 300), counts: { added: cmp.added.length, modified: cmp.modified.length, removed: cmp.removed.length } } : null,
    recent: recent.slice(0, limit).map((f) => ({
      path: f.path,
      size: f.size,
      modified_at: new Date(f.mtime).toISOString(),
      change: added.has(f.path) ? "added" : modified.has(f.path) ? "modified" : latest ? null : "unknown",
      locked_by: lockOf(f.path)?.agent ?? null,
      locked_by_name: workerName(s, lockOf(f.path)?.session_id ?? null),
    })),
    locks: locks.map((l) => ({ path: l.display_path ?? l.path, agent: l.agent, holder_name: workerName(s, l.session_id), reason: l.reason, since: l.created_at })),
  };
}
