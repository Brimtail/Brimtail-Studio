// Copies the files of a connected chat's folder into the project's own folder, so everyone works in
// one place. The chat's folder is only ever read. A file that's already there is never replaced
// unless the user picks it, what was replaced is kept, and a copy can be undone.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { newId, now } from "../db.js";
import { conflict, invalid, notFound } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "../domains/projects.js";
import { createSnapshot } from "../domains/snapshots.js";
import { safeResolve } from "../domains/workspace.js";
import { getLink, type Link } from "./links.js";

/** Every file is copied: Brimtail can't know what a project can do without. Only its own scratch folders aren't the user's. */
const BRIMTAIL_OWN = new Set([".brimtail-temp", ".brimtail-artifacts"]);
const key = (p: string) => path.resolve(p).toLowerCase();
const inside = (child: string, parent: string) => {
  const r = path.relative(key(parent), key(child));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};
export const sameFolder = (a: string, b: string) => key(real(a)) === key(real(b));

export interface FileFound {
  path: string;
  size: number;
}
export interface Scan {
  state: "same" | "no_project_folder" | "missing" | "too_wide" | "ready";
  from: string;
  to: string | null;
  added: FileFound[];
  /** In both folders with different contents; `newer_here`: the project's own copy is the newer one. */
  changed: (FileFound & { newer_here: boolean })[];
  bytes: number;
  left_out: string[];
}

/** Whether the project folder needs the chat's files at all, and why not. */
export function folderState(s: Studio, link: Link): Scan["state"] {
  const to = getProject(s, link.project_id).root_path;
  if (!to || !fs.existsSync(to)) return "no_project_folder";
  if (!link.folder || !fs.existsSync(link.folder)) return "missing";
  if (inside(real(link.folder), real(to))) return "same";
  // A chat opened in the whole user folder or drive: that isn't a project's folder.
  if (inside(os.homedir(), real(link.folder)) || path.parse(path.resolve(link.folder)).root === path.resolve(link.folder)) return "too_wide";
  return "ready";
}

const hash = async (file: string) => {
  const h = createHash("sha1");
  for await (const c of fs.createReadStream(file)) h.update(c);
  return h.digest("hex");
};
const lastCopy = (s: Studio, linkId: string) => Date.parse(s.db.get<{ t: string }>("SELECT MAX(created_at) t FROM chat_copies WHERE link_id = ? AND status = 'done'", linkId)?.t ?? "") || 0;

/** Everything earlier copies of this chat's folder brought over. */
function copiedBefore(s: Studio, linkId: string) {
  const out = new Set<string>();
  for (const { id } of s.db.all<{ id: string }>("SELECT id FROM chat_copies WHERE link_id = ?", linkId)) {
    const file = path.join(copyDir(s, id), "files.jsonl");
    if (fs.existsSync(file)) for (const l of fs.readFileSync(file, "utf8").split("\n")) if (l) out.add(JSON.parse(l).path);
  }
  return out;
}

/** What a copy would do now. After the first copy only what changed in the chat's folder since then counts. */
export async function scanFiles(s: Studio, link: Link): Promise<Scan> {
  const to = getProject(s, link.project_id).root_path;
  const out: Scan = { state: folderState(s, link), from: link.folder, to, added: [], changed: [], bytes: 0, left_out: [] };
  if (out.state !== "ready") return out;
  const since = lastCopy(s, link.id);
  const copied = since ? copiedBefore(s, link.id) : new Set<string>();
  const hasGit = fs.existsSync(path.join(to!, ".git"));
  const stack = [""];
  let n = 0;
  while (stack.length) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(link.folder, rel), { withFileTypes: true });
    } catch {
      out.left_out.push(`${rel} (can't be opened)`);
      continue;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(link.folder, r);
      if (++n % 500 === 0) await yieldTurn();
      if (e.isDirectory()) {
        if (BRIMTAIL_OWN.has(e.name)) out.left_out.push(`${r} (Brimtail's own scratch folder)`);
        else if (r === ".git" && hasGit) out.left_out.push(`${r} (the project has its own)`);
        else if (key(abs) !== key(to!) && key(abs) !== key(s.dataDir)) stack.push(r); // never the project folder into itself
        continue;
      }
      if (!e.isFile()) {
        out.left_out.push(`${r} (a link to another place)`);
        continue;
      }
      if (r === ".mcp.json" || r === ".claude/settings.local.json" || (r === ".codex/config.toml" && /brimtail|_SESSION_TOKEN|--token-file/i.test(fs.readFileSync(abs, "utf8")))) {
        out.left_out.push(`${r} (connection settings)`);
        continue;
      }
      try {
        const st = await fs.promises.stat(abs);
        const there = await fs.promises.stat(path.join(to!, r)).catch(() => null);
        // Older than the last copy: only a file that never came over still counts (not one the project has deleted since).
        if (since && Math.max(st.mtimeMs, st.birthtimeMs) <= since && (there || copied.has(r))) continue;
        if (there) {
          if (!there.isFile()) {
            out.left_out.push(`${r} (a folder with that name is there)`);
            continue;
          }
          const same = there.size === st.size && (Math.abs(there.mtimeMs - st.mtimeMs) < 2000 || (await hash(abs)) === (await hash(path.join(to!, r))));
          if (!same) out.changed.push({ path: r, size: st.size, newer_here: there.mtimeMs > st.mtimeMs });
        } else {
          out.added.push({ path: r, size: st.size });
          out.bytes += st.size;
        }
      } catch {
        out.left_out.push(`${r} (can't be read)`);
      }
    }
  }
  return out;
}

interface Job {
  done: number;
  total: number;
  stop: boolean;
  failed: string[];
  error: string | null;
  work: Promise<void>;
}
const jobs = new Map<string, Job>();
const copyDir = (s: Studio, id: string) => path.join(s.dataDir, "chat-copies", id);

/** Makes a folder inside the project, step by step, so a link in the way can't lead out of it. */
function ensureDir(root: string, rel: string, ok: Set<string>) {
  if (ok.has(rel)) return;
  let at = "";
  for (const part of rel.split("/").filter((x) => x && x !== ".")) {
    at = at ? `${at}/${part}` : part;
    const abs = safeResolve(root, at);
    if (!fs.existsSync(abs)) fs.mkdirSync(abs);
  }
  ok.add(rel);
}

/** Starts copying: every new file, and of the changed ones only those in `replace`. `picked`: the user saw the changed ones. */
export async function copyFiles(s: Studio, link: Link, replace: string[], a: Actx = USER, picked = true) {
  if (isRunning(link.id)) throw conflict("The files are being copied already");
  if (s.db.get("SELECT 1 FROM managed_runs WHERE project_id = ? AND status = 'running'", link.project_id)) throw conflict("An agent is working in this project. Wait until it's done, or press Pause, then copy.");
  const scan = await scanFiles(s, link);
  if (scan.state !== "ready") throw invalid("There is no other folder to copy from");
  const changed = new Set(scan.changed.map((f) => f.path));
  if (!Array.isArray(replace) || replace.some((p) => !changed.has(p))) throw invalid("Those files changed since you looked. Check again.");
  const take = [...scan.added.map((f) => f.path), ...replace];
  if (!take.length) throw invalid("There is nothing to copy");
  const root = scan.to!;
  const need = scan.bytes + scan.changed.filter((f) => replace.includes(f.path)).reduce((n, f) => n + f.size * 2, 0);
  const disk = await fs.promises.statfs(root).catch(() => null);
  if (disk && disk.bavail * disk.bsize < need + 500 * 1024 * 1024) throw invalid("There isn't enough free space on that drive");
  if (isRunning(link.id)) throw conflict("The files are being copied already");
  if (fs.readdirSync(root).length) createSnapshot(s, link.project_id, { label: `Before copying the files of "${link.name.slice(0, 80)}"`, kind: "manual" }, a);

  const id = newId("copy");
  const dir = copyDir(s, id);
  fs.mkdirSync(path.join(dir, "replaced"), { recursive: true });
  s.db.run("INSERT INTO chat_copies (id, link_id, project_id, created_at) VALUES (?,?,?,?)", id, link.id, link.project_id, now());
  const job: Job = { done: 0, total: take.length, stop: false, failed: [], error: null, work: Promise.resolve() };
  jobs.set(link.id, job);
  const list = path.join(dir, "files.jsonl");
  const count = { added: 0, replaced: 0, bytes: 0 };
  const okDirs = new Set<string>();
  const over = new Set(replace);

  async function work() {
    for (const [i, rel] of take.entries()) {
      if (job.stop) break;
      if (i % 20 === 0) await yieldTurn();
      const src = path.join(link.folder, rel);
      const temp = `${path.join(root, rel)}.brimtail-copy`;
      try {
        ensureDir(root, path.posix.dirname(rel), okDirs);
        const dest = safeResolve(root, rel);
        const st = await fs.promises.stat(src);
        let old: string | null = null;
        if (over.has(rel)) {
          old = `${i}`;
          await fs.promises.copyFile(dest, path.join(dir, "replaced", old));
        }
        await fs.promises.copyFile(src, temp);
        await fs.promises.chmod(temp, 0o666);
        await fs.promises.utimes(temp, st.atime, st.mtime);
        if (!old && fs.existsSync(dest)) throw new Error("appeared meanwhile");
        // Written down before it happens, so an interrupted copy can still be undone.
        const made = await fs.promises.stat(temp);
        fs.appendFileSync(list, JSON.stringify({ path: rel, size: made.size, mtime: Math.round(made.mtimeMs), old }) + "\n");
        await fs.promises.rename(temp, dest);
        count[old ? "replaced" : "added"]++;
        count.bytes += st.size;
      } catch {
        fs.rmSync(temp, { force: true });
        job.failed.push(rel);
      }
      job.done++;
    }
    s.db.run("UPDATE chat_copies SET status = ?, added = ?, replaced = ?, bytes = ? WHERE id = ?", job.stop || job.failed.length || (!picked && scan.changed.length) ? "partly" : "done", count.added, count.replaced, count.bytes, id);
    s.log(a, link.project_id, "chat.files_copied", { type: "chat", id: link.id }, count);
  }
  running.add(link.id);
  job.work = work()
    .catch((e) => {
      job.error = String(e?.message ?? e);
    })
    .finally(() => {
      running.delete(link.id);
      if (s.db.raw.isOpen) s.emit({ topic: "projects", project_id: link.project_id });
    });
  return copyStatus(s, link);
}
const running = new Set<string>();
const isRunning = (linkId: string) => running.has(linkId);
export const copyDone = (linkId: string) => jobs.get(linkId)?.work ?? Promise.resolve();

export function copyStatus(s: Studio, link: Link) {
  const job = jobs.get(link.id);
  const last = s.db.get<any>("SELECT id, status, added, replaced, bytes, created_at FROM chat_copies WHERE link_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", link.id) ?? null;
  return {
    running: isRunning(link.id), done: job?.done ?? 0, total: job?.total ?? 0, failed: job?.failed.slice(0, 50) ?? [], error: job?.error ?? null,
    last: last && { ...last, status: last.status === "running" && !isRunning(link.id) ? "partly" : last.status },
  };
}

/** Puts the project folder back as it was before the newest copy. Files changed since then are kept. */
export async function undoCopy(s: Studio, link: Link) {
  if (isRunning(link.id)) throw conflict("Stop the copying first");
  const row = s.db.get<{ id: string }>("SELECT id FROM chat_copies WHERE link_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", link.id);
  const root = getProject(s, link.project_id).root_path;
  if (!row || !root) throw notFound("A copy to undo");
  running.add(link.id); // no copy starts meanwhile
  try {
    return await takeOut(s, link, row.id, root);
  } finally {
    running.delete(link.id);
  }
}
async function takeOut(s: Studio, link: Link, copyId: string, root: string) {
  const dir = copyDir(s, copyId);
  const file = path.join(dir, "files.jsonl");
  let n = 0;
  const out = { removed: 0, restored: 0, kept: [] as string[] };
  const folders = new Set<string>();
  for (const line of fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []) {
    if (++n % 50 === 0) await yieldTurn();
    const f = JSON.parse(line) as { path: string; size: number; mtime: number; old: string | null };
    const abs = safeResolve(root, f.path);
    const st = fs.existsSync(abs) ? fs.statSync(abs) : null;
    if (!st) {
      if (!f.old) continue;
    } else if (st.size !== f.size || Math.abs(st.mtimeMs - f.mtime) > 2) {
      out.kept.push(f.path);
      continue;
    }
    if (f.old) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(path.join(dir, "replaced", f.old), abs);
      out.restored++;
    } else {
      fs.rmSync(abs);
      for (let d = path.dirname(abs); d !== path.resolve(root) && inside(d, root); d = path.dirname(d)) folders.add(d);
      out.removed++;
    }
  }
  // Folders left empty by this, deepest first. rmdir only removes empty ones.
  for (const d of [...folders].sort((x, y) => y.length - x.length))
    try {
      fs.rmdirSync(d);
    } catch {}
  s.db.run("DELETE FROM chat_copies WHERE id = ?", copyId);
  jobs.delete(link.id);
  if (!out.kept.length) fs.rmSync(dir, { recursive: true, force: true }); // else what was replaced stays findable
  s.log(USER, link.project_id, "chat.files_undone", { type: "chat", id: link.id }, { ...out, kept: out.kept.length });
  s.emit({ topic: "projects", project_id: link.project_id });
  return out;
}

const cut = (x: Scan) => ({
  ...x, added: x.added.slice(0, 200), changed: x.changed.slice(0, 2000), left_out: x.left_out.slice(0, 200),
  added_count: x.added.length, changed_count: x.changed.length,
});
export const fileAdmin: Record<string, (s: Studio, p: any) => unknown> = {
  "files.chat_scan": async (s, { project_id: p, id }) => cut(await scanFiles(s, getLink(s, p, id))),
  "files.chat_copy": (s, { project_id: p, id, replace = [] }) => copyFiles(s, getLink(s, p, id), replace),
  "files.chat_status": (s, { project_id: p, id }) => copyStatus(s, getLink(s, p, id)),
  "files.chat_stop": (s, { project_id: p, id }) => {
    const link = getLink(s, p, id);
    const job = jobs.get(link.id);
    if (job && isRunning(link.id)) job.stop = true;
    return copyStatus(s, link);
  },
  "files.chat_undo": (s, { project_id: p, id }) => undoCopy(s, getLink(s, p, id)),
};
