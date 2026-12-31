import path from "node:path";
import type { FileLock } from "@brimtail/shared-types";
import { newId, now } from "../db.js";
import { conflict, invalid } from "../errors.js";
import { SYSTEM, USER, type Actx, type Studio } from "../studio.js";
import { sendMessage } from "./messages.js";
import { nameOf, workerName } from "./workers.js";

/** Binary assets can only ever be held by one session at a time. */
export const BINARY_EXTENSIONS = [".blend", ".blend1", ".rbxl", ".rbxlx", ".rbxm", ".rbxmx", ".fbx", ".psd", ".png", ".jpg", ".jpeg", ".wav", ".mp3", ".zip", ".exe", ".dll", ".uasset"];

export function normalizeLockPath(p: string): string {
  if (!p || typeof p !== "string") throw invalid("Path is required");
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) throw invalid("Use a path relative to the project folder");
  const norm = path.posix.normalize(p.replace(/\\/g, "/"));
  if (norm.startsWith("..") || norm === ".") throw invalid("Path must stay inside the project folder");
  return norm.toLowerCase();
}

/** Same checks as normalizeLockPath, but keeps the capitals the caller used (for display). */
const displayPath = (p: string) => path.posix.normalize(p.replace(/\\/g, "/"));

// Matching uses the lower-case path; everything shown uses the original spelling.
const rowToLock = (r: any): FileLock => {
  const { display_path, worker, ...rest } = r;
  return { ...rest, path: display_path ?? r.path, exclusive: !!r.exclusive, ...(worker ? { holder_name: worker } : {}) };
};

function purgeExpired(s: Studio, projectId: string) {
  s.db.run("DELETE FROM file_locks WHERE project_id = ? AND expires_at IS NOT NULL AND expires_at < ?", projectId, now());
}

export function listLocks(s: Studio, projectId: string): FileLock[] {
  purgeExpired(s, projectId);
  return s.db.all("SELECT *, (SELECT worker FROM sessions x WHERE x.id = file_locks.session_id) AS worker FROM file_locks WHERE project_id = ? ORDER BY created_at", projectId).map(rowToLock);
}

export function acquireLock(
  s: Studio,
  projectId: string,
  input: { path: string; reason?: string; minutes?: number },
  a: Actx,
): FileLock {
  purgeExpired(s, projectId);
  const p = normalizeLockPath(input.path);
  const minutes = Math.max(1, Math.min(input.minutes ?? 60, 24 * 60));
  const existing = s.db.get<any>("SELECT * FROM file_locks WHERE project_id = ? AND path = ?", projectId, p);
  if (existing) {
    if (existing.session_id === a.sessionId && existing.agent === a.actor) {
      s.db.run("UPDATE file_locks SET expires_at = ? WHERE id = ?", new Date(Date.now() + minutes * 60_000).toISOString(), existing.id);
      return rowToLock(s.db.get("SELECT * FROM file_locks WHERE id = ?", existing.id));
    }
    const shown = existing.display_path ?? p;
    const holder = workerName(s, existing.session_id) ?? existing.agent;
    s.notify(projectId, "conflict", `Lock conflict on ${shown}`, `${a.sessionId ? nameOf(s, a.sessionId, a.actor) : a.actor} tried to lock a file held by ${holder}`, "warning");
    throw conflict(`${shown} is locked by ${holder}${existing.reason ? ` (${existing.reason})` : ""}. Coordinate before editing.`);
  }
  const id = newId("lck");
  s.db.run(
    "INSERT INTO file_locks (id, project_id, path, display_path, session_id, agent, exclusive, reason, created_at, expires_at) VALUES (?,?,?,?,?,?,1,?,?,?)",
    id,
    projectId,
    p,
    displayPath(input.path),
    a.sessionId,
    a.actor,
    input.reason ?? "",
    now(),
    new Date(Date.now() + minutes * 60_000).toISOString(),
  );
  // Which task it's for (the one this session is on), so the task and its handoff can list its files.
  const task = a.sessionId
    ? s.db.get<{ id: string }>(
        `SELECT t.id FROM tasks t WHERE t.project_id = ? AND t.owner_session_id = ? AND t.status IN ('in_progress','testing','blocked')
         ORDER BY (SELECT MAX(e.rowid) FROM task_events e WHERE e.task_id = t.id AND e.kind = 'claim') DESC LIMIT 1`,
        projectId,
        a.sessionId,
      )?.id
    : undefined;
  s.log(a, projectId, "lock.acquire", { type: "file", id: p }, { binary: BINARY_EXTENSIONS.includes(path.extname(p)), ...(task ? { task_id: task, path: displayPath(input.path) } : {}) });
  s.emit({ topic: "locks", project_id: projectId });
  return rowToLock(s.db.get("SELECT * FROM file_locks WHERE id = ?", id));
}

/**
 * Releasing a file that isn't locked is not an error (it's already free; e.g. completing a
 * task unlocks that task's files). Releasing someone else's lock still is.
 */
export function releaseLock(s: Studio, projectId: string, filePath: string, a: Actx): { released: boolean } {
  purgeExpired(s, projectId); // an expired lock holds nothing, whoever took it
  const p = normalizeLockPath(filePath);
  const l = s.db.get<any>("SELECT * FROM file_locks WHERE project_id = ? AND path = ?", projectId, p);
  if (!l) return { released: false };
  if (a.actor !== "user" && l.session_id !== a.sessionId) throw conflict(`${l.display_path ?? p} is locked by ${workerName(s, l.session_id) ?? l.agent}; you can only release your own locks`);
  s.db.run("DELETE FROM file_locks WHERE id = ?", l.id);
  s.log(a, projectId, "lock.release", { type: "file", id: p });
  s.emit({ topic: "locks", project_id: projectId });
  return { released: true };
}

/** Used by agents before writing: returns who holds the file, if anyone other than the caller. */
export function checkLock(s: Studio, projectId: string, filePath: string, a: Actx = USER) {
  purgeExpired(s, projectId);
  const p = normalizeLockPath(filePath);
  const l = s.db.get<any>("SELECT * FROM file_locks WHERE project_id = ? AND path = ?", projectId, p);
  return { path: l?.display_path ?? displayPath(filePath), locked: !!l, held_by_you: !!l && l.session_id === a.sessionId, holder: workerName(s, l?.session_id) ?? l?.agent ?? null, binary: BINARY_EXTENSIONS.includes(path.extname(p)) };
}

/**
 * Locked-file change warning: an agent says it's working on, changed, or wants reviewed a file the
 * OTHER agent has locked. The call still goes through (the agent may be right), but the user gets a
 * notification and the lock holder a message (it reads it next time; it isn't woken for it).
 * Returns the warnings so the calling agent sees them too.
 */
export function warnForeignLocks(s: Studio, projectId: string, agent: string, files: string[] | undefined, doing: string): string[] {
  if (!files?.length) return [];
  purgeExpired(s, projectId);
  const warnings: string[] = [];
  for (const f of [...new Set(files)].slice(0, 100)) {
    let p: string;
    try {
      p = normalizeLockPath(f);
    } catch {
      continue;
    }
    const l = s.db.get<{ agent: string; reason: string }>("SELECT agent, reason FROM file_locks WHERE project_id = ? AND path = ? AND agent <> ?", projectId, p, agent);
    if (!l) continue;
    const w = `${p} is locked by ${l.agent}${l.reason ? ` (${l.reason})` : ""}, but ${agent} ${doing}.`;
    warnings.push(w);
    s.notify(projectId, "agent_error", `Locked file touched: ${p}`, w, "warning");
    try {
      sendMessage(s, projectId, { recipient: l.agent as any, kind: "progress", body: `Heads-up: ${w} Check it before you continue, and coordinate with ${agent}.`, metadata: { lock_warning: p, no_wake: true }, thread_of: agent as any }, SYSTEM);
    } catch {
      /* conversation closed or at its limit: the notification still reaches the user */
    }
  }
  return warnings;
}
