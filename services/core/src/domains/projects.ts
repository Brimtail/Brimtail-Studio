import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { AgentId, AgentStatus, Permission, Project, Session } from "@brimtail/shared-types";
import { AGENT_IDS, AGENT_STATUSES, PERMISSIONS } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { forbidden, invalid, notFound, unauthorized } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";

// ---------------- Projects ----------------

const rowToProject = (r: any): Project => ({ ...r, settings: json(r.settings, {}) });

export function listProjects(s: Studio, includeArchived = false): Project[] {
  return s.db
    .all(`SELECT * FROM projects ${includeArchived ? "" : "WHERE status = 'active'"} ORDER BY created_at`)
    .map(rowToProject);
}

export function getProject(s: Studio, id: string): Project {
  const r = s.db.get("SELECT * FROM projects WHERE id = ?", id);
  if (!r) throw notFound("Project");
  return rowToProject(r);
}

function checkRootPath(p: string | null | undefined): string | null {
  if (!p) return null;
  const abs = path.resolve(p);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw invalid(`Folder does not exist: ${abs}`);
  return abs;
}

export function createProject(
  s: Studio,
  input: { name: string; description?: string; root_path?: string | null; requirements?: string },
  a: Actx = USER,
): Project {
  const name = input.name?.trim();
  if (!name) throw invalid("Project name is required");
  const id = newId("prj");
  const t = now();
  s.db.run(
    "INSERT INTO projects (id, name, description, root_path, requirements, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
    id,
    name,
    input.description ?? "",
    checkRootPath(input.root_path),
    input.requirements ?? "",
    t,
    t,
  );
  s.log(a, id, "project.create", { type: "project", id }, { name });
  s.emit({ topic: "projects", project_id: id });
  return getProject(s, id);
}

export function updateProject(
  s: Studio,
  id: string,
  patch: Partial<Pick<Project, "name" | "description" | "root_path" | "requirements" | "progress" | "status" | "settings">>,
  a: Actx = USER,
): Project {
  const p = getProject(s, id);
  const next = {
    name: patch.name?.trim() || p.name,
    description: patch.description ?? p.description,
    root_path: patch.root_path !== undefined ? checkRootPath(patch.root_path) : p.root_path,
    requirements: patch.requirements ?? p.requirements,
    progress: patch.progress ?? p.progress,
    status: patch.status ?? p.status,
    settings: patch.settings ?? p.settings,
  };
  s.db.run(
    "UPDATE projects SET name=?, description=?, root_path=?, requirements=?, progress=?, status=?, settings=?, updated_at=? WHERE id=?",
    next.name,
    next.description,
    next.root_path,
    next.requirements,
    next.progress,
    next.status,
    JSON.stringify(next.settings),
    now(),
    id,
  );
  s.log(a, id, "project.update", { type: "project", id }, { fields: Object.keys(patch) });
  s.emit({ topic: "projects", project_id: id });
  return getProject(s, id);
}

/** Permanently deletes a project and everything in it (cascades). UI requires typed confirmation. */
export function deleteProject(s: Studio, id: string, a: Actx = USER) {
  getProject(s, id);
  s.db.tx(() => {
    s.db.run("DELETE FROM projects WHERE id = ?", id);
    s.db.run("DELETE FROM activity_logs WHERE project_id = ?", id);
  });
  s.log(a, null, "project.delete", { type: "project", id });
  s.emit({ topic: "projects", project_id: id });
}

// ---------------- Sessions (authorization) ----------------

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const rowToSession = (s: Studio, r: any): Session => ({
  ...r,
  managed: !!r.managed,
  cli_session: r.cli_session ?? null,
  files_in_progress: json(r.files_in_progress, []),
  permissions: s.db
    .all<{ permission: Permission }>("SELECT permission FROM session_permissions WHERE session_id = ? ORDER BY permission", r.id)
    .map((x) => x.permission),
});

export function listSessions(s: Studio, projectId?: string): Session[] {
  const rows = projectId
    ? s.db.all("SELECT * FROM sessions WHERE project_id = ? ORDER BY authorized_at DESC", projectId)
    : s.db.all("SELECT * FROM sessions ORDER BY authorized_at DESC");
  return rows.map((r) => rowToSession(s, r));
}

export function getSession(s: Studio, id: string): Session {
  const r = s.db.get("SELECT * FROM sessions WHERE id = ?", id);
  if (!r) throw notFound("Session");
  return rowToSession(s, r);
}

/**
 * Authorizes a new session for exactly one project. The token is returned ONCE and
 * only its hash is stored. The project and permissions are bound to the token here
 * and can never be changed by the agent.
 */
export function authorizeSession(
  s: Studio,
  input: { project_id: string; agent_id: AgentId; label?: string; workspace?: string | null; permissions?: Permission[] },
  a: Actx = USER,
): { session: Session; token: string } {
  const project = getProject(s, input.project_id);
  if (project.status !== "active") throw invalid("Cannot authorize a session on an archived project");
  if (!AGENT_IDS.includes(input.agent_id)) throw invalid("Unknown agent");
  const perms = input.permissions ?? [...PERMISSIONS];
  for (const p of perms) if (!PERMISSIONS.includes(p)) throw invalid(`Unknown permission ${p}`);
  const token = `bts_${randomBytes(32).toString("base64url")}`;
  const id = newId("ses");
  s.db.tx(() => {
    s.db.run(
      "INSERT INTO sessions (id, project_id, agent_id, label, workspace, token_hash, status, authorized_at) VALUES (?,?,?,?,?,?,'authorized',?)",
      id,
      project.id,
      input.agent_id,
      input.label ?? "",
      input.workspace ?? project.root_path,
      hashToken(token),
      now(),
    );
    for (const p of perms) s.db.run("INSERT INTO session_permissions (session_id, permission) VALUES (?,?)", id, p);
  });
  s.log(a, project.id, "session.authorize", { type: "session", id }, { agent: input.agent_id, permissions: perms });
  s.emit({ topic: "sessions", project_id: project.id });
  return { session: getSession(s, id), token };
}

/** Revocation takes effect on the very next request: every agent call re-checks the token. */
export function revokeSession(s: Studio, id: string, a: Actx = USER): Session {
  const ses = getSession(s, id);
  s.db.tx(() => {
    s.db.run(
      "UPDATE sessions SET status='revoked', revoked_at=?, activity_status='offline', current_activity=NULL WHERE id=?",
      now(),
      id,
    );
    s.db.run("DELETE FROM file_locks WHERE session_id = ?", id);
    s.db.run("UPDATE tasks SET owner_session_id = NULL WHERE owner_session_id = ?", id);
  });
  s.log(a, ses.project_id, "session.revoke", { type: "session", id });
  s.emit({ topic: "sessions", project_id: ses.project_id });
  return getSession(s, id);
}

export function setSessionPermissions(s: Studio, id: string, perms: Permission[], a: Actx = USER): Session {
  const ses = getSession(s, id);
  for (const p of perms) if (!PERMISSIONS.includes(p)) throw invalid(`Unknown permission ${p}`);
  s.db.tx(() => {
    s.db.run("DELETE FROM session_permissions WHERE session_id = ?", id);
    for (const p of perms) s.db.run("INSERT INTO session_permissions (session_id, permission) VALUES (?,?)", id, p);
  });
  s.log(a, ses.project_id, "session.permissions", { type: "session", id }, { permissions: perms });
  s.emit({ topic: "sessions", project_id: ses.project_id });
  return getSession(s, id);
}

export function setSessionProviderRef(s: Studio, id: string, ref: string | null, a: Actx = USER) {
  const ses = getSession(s, id);
  s.db.run("UPDATE sessions SET provider_session_ref = ? WHERE id = ?", ref, id);
  s.log(a, ses.project_id, "session.provider_ref", { type: "session", id });
  s.emit({ topic: "sessions", project_id: ses.project_id });
}

/**
 * Gives a session a brand-new key (the old one stops working immediately). Managed mode uses
 * this so a managed session's key only ever lives in memory / a file in the data folder for the
 * current app run, never in the database.
 */
export function rotateSessionToken(s: Studio, sessionId: string): string {
  const ses = getSession(s, sessionId);
  if (ses.status !== "authorized") throw unauthorized("Session has been revoked");
  const token = `bts_${randomBytes(32).toString("base64url")}`;
  s.db.run("UPDATE sessions SET token_hash = ? WHERE id = ?", hashToken(token), sessionId);
  return token;
}

export interface AgentContext {
  sessionId: string;
  projectId: string;
  agentId: AgentId;
  permissions: Set<Permission>;
}

/** The single gate every agent request passes through. */
export function resolveToken(s: Studio, token: string | undefined | null): AgentContext {
  if (!token || typeof token !== "string") throw unauthorized("Missing session token");
  const r = s.db.get<any>(
    `SELECT s.id, s.project_id, s.agent_id, s.status, s.connected_at, s.activity_status, p.status AS project_status
       FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.token_hash = ?`,
    hashToken(token),
  );
  if (!r) throw unauthorized("Unknown session token");
  if (r.status !== "authorized") throw unauthorized("Session has been revoked");
  if (r.project_status !== "active") throw unauthorized("Project is archived");
  const perms = s.db
    .all<{ permission: Permission }>("SELECT permission FROM session_permissions WHERE session_id = ?", r.id)
    .map((x) => x.permission);
  const t = now();
  s.db.run(
    "UPDATE sessions SET last_activity_at = ?, connected_at = COALESCE(connected_at, ?), activity_status = CASE WHEN activity_status = 'offline' THEN 'idle' ELSE activity_status END WHERE id = ?",
    t,
    t,
    r.id,
  );
  // It just came online: the app shows that right away.
  if (!r.connected_at || r.activity_status === "offline") s.emit({ topic: "sessions", project_id: r.project_id });
  return { sessionId: r.id, projectId: r.project_id, agentId: r.agent_id, permissions: new Set(perms) };
}

export function reportActivity(
  s: Studio,
  ctx: AgentContext,
  input: { status: AgentStatus; activity?: string | null; task_id?: string | null; files?: string[] },
) {
  if (!AGENT_STATUSES.includes(input.status)) throw invalid("Unknown status");
  if (input.task_id) {
    const t = s.db.get("SELECT id FROM tasks WHERE id = ? AND project_id = ?", input.task_id, ctx.projectId);
    if (!t) throw notFound("Task");
  }
  s.db.run(
    "UPDATE sessions SET activity_status=?, current_activity=?, current_task_id=?, files_in_progress=?, last_activity_at=? WHERE id=?",
    input.status,
    input.activity ?? null,
    input.task_id ?? null,
    JSON.stringify(input.files ?? []),
    now(),
    ctx.sessionId,
  );
  s.emit({ topic: "sessions", project_id: ctx.projectId });
}

/**
 * The user's "Clear" in the Agent Monitor: forgets a session's leftover status, activity, current
 * task and files in progress, and hides blocker messages older than now. Nothing else changes
 * (tasks, locks and messages stay as they are).
 */
export function clearSessionActivity(s: Studio, sessionId: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can clear a session's status");
  const r = s.db.get<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = ?", sessionId);
  if (!r) throw notFound("Session");
  s.db.run(
    "UPDATE sessions SET activity_status = 'idle', current_activity = NULL, current_task_id = NULL, files_in_progress = '[]', blockers_cleared_at = ? WHERE id = ?",
    now(),
    sessionId,
  );
  s.log(a, r.project_id, "session.clear", { type: "session", id: sessionId });
  s.emit({ topic: "sessions", project_id: r.project_id });
}

/**
 * Blockers that still stand. One is over once its task isn't blocked any more, or (without a task)
 * once the agent claimed or finished something afterwards, or after two days.
 */
export function currentBlockers(s: Studio, sess: { id: string; project_id: string; agent_id: string; blockers_cleared_at?: string | null }) {
  const rows = s.db.all<{ id: string; body: string; created_at: string; task_id: string | null }>(
    "SELECT id, body, created_at, json_extract(metadata, '$.task_id') AS task_id FROM messages WHERE sender_session_id = ? AND kind = 'blocker' AND created_at > ? ORDER BY created_at DESC LIMIT 10",
    sess.id,
    sess.blockers_cleared_at ?? "",
  );
  return rows
    .filter((b) => {
      if (b.task_id) return s.db.get<{ status: string }>("SELECT status FROM tasks WHERE id = ? AND project_id = ?", b.task_id, sess.project_id)?.status === "blocked";
      if (Date.now() - Date.parse(b.created_at) > 2 * 86_400_000) return false;
      return !s.db.get("SELECT 1 FROM task_events WHERE project_id = ? AND actor = ? AND kind IN ('claim','completed') AND created_at > ?", sess.project_id, sess.agent_id, b.created_at);
    })
    .slice(0, 3)
    .map(({ id, body, created_at }) => ({ id, body, created_at }));
}

/** What a session is really doing, worked out from evidence (not just what it last reported). */
export const STALE_MINUTES = 15;
export function sessionState(
  sess: { activity_status: string; last_activity_at: string | null; connected_at: string | null },
  ev: { running: boolean; usageLimited: boolean; awaitingReview: boolean },
): { state: "running" | "active" | "awaiting_review" | "usage_limited" | "idle" | "stale" | "disconnected"; why: string } {
  const age = sess.last_activity_at ? (Date.now() - Date.parse(sess.last_activity_at)) / 60_000 : Infinity;
  const busy = ["planning", "working", "testing", "reviewing", "blocked", "waiting_for_approval"].includes(sess.activity_status);
  if (ev.running) return { state: "running", why: "Brimtail is running it right now (managed mode)" };
  if (ev.usageLimited) return { state: "usage_limited", why: "Out of usage until its limit resets" };
  if (!sess.last_activity_at) return { state: "disconnected", why: "Authorized, but it has never called the studio" };
  if (busy && age > STALE_MINUTES)
    return { state: "stale", why: `Says "${sess.activity_status.replace(/_/g, " ")}" but hasn't been heard from in ${Math.round(age)} min: probably finished or closed` };
  if (ev.awaitingReview) return { state: "awaiting_review", why: "Its work is waiting for a review" };
  if (busy) return { state: "active", why: `Reported ${sess.activity_status.replace(/_/g, " ")} ${Math.max(0, Math.round(age))} min ago` };
  if (age > 24 * 60) return { state: "disconnected", why: "No contact for over a day" };
  return { state: "idle", why: "Connected, nothing in progress" };
}

/** Marks every authorized session paused/offline-safe (used by emergency stop and limits). */
export function setAgentSessionsStatus(s: Studio, agentId: AgentId | null, status: AgentStatus) {
  if (agentId) s.db.run("UPDATE sessions SET activity_status=? WHERE agent_id=? AND status='authorized'", status, agentId);
  else s.db.run("UPDATE sessions SET activity_status=? WHERE status='authorized'", status);
  s.emit({ topic: "sessions", project_id: null });
}
