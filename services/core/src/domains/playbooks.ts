// Playbooks: reusable templates the agents write for themselves. One playbook = how to tackle one kind
// of objective (e.g. "Roblox obby level", "Python CLI tool"): the steps, who did what best, the tools
// that worked, and lessons learned.
//   - project playbooks: written by the agents (or you) in a project; only that project sees them.
//   - library playbooks: ones YOU publish from a project. Every project's agents can read them
//     (that's your choice to share; agents can't publish or change library entries themselves).
//   - offers: an agent can suggest one of its project's playbooks for the library. You say yes or no.
import type { AgentId } from "@brimtail/shared-types";
import { AGENT_IDS } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { findSecret } from "../secrets.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";

export interface Playbook {
  id: string;
  project_id: string | null;
  scope: "project" | "library";
  title: string;
  applies_to: string;
  summary: string;
  steps: string[];
  roles: Partial<Record<AgentId, string>>;
  tools: string[];
  lessons: string[];
  created_by: string;
  version: number;
  uses: number;
  source_project_name: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlaybookInput {
  title: string;
  applies_to?: string;
  summary?: string;
  steps?: string[];
  roles?: Partial<Record<AgentId, string>>;
  tools?: string[];
  lessons?: string[];
}

const isAgent = (a: Actx) => (AGENT_IDS as readonly string[]).includes(a.actor);
const row = (r: any): Playbook => ({ ...r, steps: json(r.steps, []), roles: json(r.roles, {}), tools: json(r.tools, []), lessons: json(r.lessons, []) });

/** A playbook this project may see: its own, or one in the library. */
export function getPlaybook(s: Studio, projectId: string, id: string): Playbook {
  const r = s.db.get<any>("SELECT * FROM playbooks WHERE id = ? AND (scope = 'library' OR project_id = ?)", id, projectId);
  if (!r) throw notFound("Playbook");
  return row(r);
}

export function listPlaybooks(s: Studio, projectId: string) {
  getProject(s, projectId);
  return s.db
    .all<any>("SELECT * FROM playbooks WHERE scope = 'library' OR project_id = ? ORDER BY scope = 'project' DESC, updated_at DESC LIMIT 200", projectId)
    .map(row);
}

function clean(input: PlaybookInput) {
  const list = (xs: unknown, max: number, len = 1000) => (Array.isArray(xs) ? xs.map((x) => String(x).trim()).filter(Boolean).slice(0, max).map((x) => x.slice(0, len)) : []);
  const title = String(input.title ?? "").trim().slice(0, 200);
  if (!title) throw invalid("A playbook needs a title");
  const roles: Partial<Record<AgentId, string>> = {};
  for (const a of AGENT_IDS) if (input.roles?.[a]) roles[a] = String(input.roles[a]).slice(0, 2000);
  return {
    title,
    applies_to: String(input.applies_to ?? "").slice(0, 1000),
    summary: String(input.summary ?? "").slice(0, 4000),
    steps: list(input.steps, 40),
    roles,
    tools: list(input.tools, 60, 300),
    lessons: list(input.lessons, 40),
  };
}

/** Creates a project playbook, or updates one of this project's playbooks (playbook_id). */
export function savePlaybook(s: Studio, projectId: string, input: PlaybookInput & { playbook_id?: string }, a: Actx = USER): Playbook {
  getProject(s, projectId);
  const c = clean(input);
  const secret = findSecret(s, JSON.stringify(c));
  if (secret) throw invalid(`Rejected: playbook looks like it contains a ${secret}`);
  const t = now();
  let id = input.playbook_id;
  if (id) {
    const cur = getPlaybook(s, projectId, id);
    if (cur.scope === "library") throw forbidden("Library playbooks are read-only: save an improved copy in this project (leave out playbook_id); the user can publish it.");
    s.db.run(
      "UPDATE playbooks SET title=?, applies_to=?, summary=?, steps=?, roles=?, tools=?, lessons=?, version=version+1, updated_at=? WHERE id=?",
      c.title, c.applies_to, c.summary, JSON.stringify(c.steps), JSON.stringify(c.roles), JSON.stringify(c.tools), JSON.stringify(c.lessons), t, id,
    );
  } else {
    id = newId("pbk");
    s.db.run(
      "INSERT INTO playbooks (id, project_id, scope, title, applies_to, summary, steps, roles, tools, lessons, created_by, created_at, updated_at) VALUES (?,?,'project',?,?,?,?,?,?,?,?,?,?)",
      id, projectId, c.title, c.applies_to, c.summary, JSON.stringify(c.steps), JSON.stringify(c.roles), JSON.stringify(c.tools), JSON.stringify(c.lessons), a.actor, t, t,
    );
  }
  s.log(a, projectId, "playbook.save", { type: "playbook", id }, { title: c.title });
  s.emit({ topic: "team", project_id: projectId });
  return getPlaybook(s, projectId, id);
}

/** Reading a playbook to use it counts as a use (shown in the UI). */
export function usePlaybook(s: Studio, projectId: string, id: string, a: Actx): Playbook {
  const p = getPlaybook(s, projectId, id);
  if (isAgent(a)) s.db.run("UPDATE playbooks SET uses = uses + 1 WHERE id = ?", id);
  return { ...p, uses: p.uses + (isAgent(a) ? 1 : 0) };
}

/** User only: copy a project playbook into the shared library (replacing an earlier copy with the same title). */
export function publishPlaybook(s: Studio, projectId: string, id: string, a: Actx = USER): Playbook {
  if (a.actor !== "user") throw forbidden("Only the user can publish a playbook to the library");
  const p = getPlaybook(s, projectId, id);
  if (p.scope === "library") throw invalid("It's already in the library");
  const t = now();
  const existing = s.db.get<any>("SELECT id FROM playbooks WHERE scope = 'library' AND title = ?", p.title);
  const project = getProject(s, projectId);
  const lib = existing?.id ?? newId("pbk");
  if (existing)
    s.db.run(
      "UPDATE playbooks SET applies_to=?, summary=?, steps=?, roles=?, tools=?, lessons=?, version=version+1, source_project_name=?, updated_at=? WHERE id=?",
      p.applies_to, p.summary, JSON.stringify(p.steps), JSON.stringify(p.roles), JSON.stringify(p.tools), JSON.stringify(p.lessons), project.name, t, lib,
    );
  else
    s.db.run(
      "INSERT INTO playbooks (id, project_id, scope, title, applies_to, summary, steps, roles, tools, lessons, created_by, source_project_name, created_at, updated_at) VALUES (?,NULL,'library',?,?,?,?,?,?,?,?,?,?,?)",
      lib, p.title, p.applies_to, p.summary, JSON.stringify(p.steps), JSON.stringify(p.roles), JSON.stringify(p.tools), JSON.stringify(p.lessons), p.created_by, project.name, t, t,
    );
  s.db.run("UPDATE playbook_offers SET status = 'approved', decided_at = ? WHERE playbook_id = ? AND status = 'pending'", t, id);
  s.log(a, projectId, "playbook.publish", { type: "playbook", id: lib }, { from: id });
  s.emit({ topic: "team", project_id: null });
  return getPlaybook(s, projectId, lib);
}

// ---------------- offers for the library ----------------

export interface PlaybookOffer {
  id: string;
  project_id: string;
  project_name: string;
  offered_by: string;
  why: string;
  created_at: string;
  /** The playbook as it is now: what you'd be sharing. */
  playbook: Playbook;
  /** A library playbook with the same title: yes replaces it. */
  replaces: boolean;
}

/** An agent suggests one of this project's playbooks for every project. It waits for you. */
export function offerPlaybook(s: Studio, projectId: string, input: { playbook_id: string; why: string }, a: Actx) {
  const p = getPlaybook(s, projectId, input.playbook_id);
  if (p.scope === "library") throw invalid("It's already in the library");
  const last = s.db.get<any>("SELECT status, version FROM playbook_offers WHERE playbook_id = ? ORDER BY rowid DESC LIMIT 1", p.id);
  if (last?.status === "pending") throw conflict("Already suggested; waiting for the user");
  if (last && last.version >= p.version)
    throw conflict(last.status === "rejected" ? "The user said no to this one. Suggest it again only after a real improvement (playbook_save)." : "The user already added this version to the library");
  const why = String(input.why ?? "").trim().slice(0, 1000);
  if (!why) throw invalid("Say in a sentence why it helps other projects");
  const secret = findSecret(s, why);
  if (secret) throw invalid(`Rejected: the reason looks like it contains a ${secret}`);
  const id = newId("pbo");
  s.db.run("INSERT INTO playbook_offers (id, project_id, playbook_id, version, offered_by, why, created_at) VALUES (?,?,?,?,?,?,?)", id, projectId, p.id, p.version, a.actor, why, now());
  s.log(a, projectId, "playbook.offer", { type: "playbook", id: p.id }, { offer: id });
  s.notify(projectId, "approval_required", `Playbooks: ${a.actor === "codex" ? "Codex" : "Claude"} suggests "${p.title}" for all projects`, why, "info");
  s.emit({ topic: "team", project_id: null });
  return { offer_id: id, status: "pending", note: "The user decides. Don't wait for it." };
}

/** What waits for you, from every project. */
export function listPlaybookOffers(s: Studio): PlaybookOffer[] {
  return s.db
    .all<any>("SELECT o.*, p.name project_name FROM playbook_offers o JOIN projects p ON p.id = o.project_id WHERE o.status = 'pending' AND p.status = 'active' ORDER BY o.rowid DESC")
    .map((o) => {
      const playbook = getPlaybook(s, o.project_id, o.playbook_id);
      return {
        id: o.id, project_id: o.project_id, project_name: o.project_name, offered_by: o.offered_by, why: o.why, created_at: o.created_at, playbook,
        replaces: !!s.db.get("SELECT 1 FROM playbooks WHERE scope = 'library' AND title = ?", playbook.title),
      };
    });
}

/** Your yes or no. `version` is the one you read: if an agent changed it since, you look again first. */
export function decidePlaybookOffer(s: Studio, id: string, approve: boolean, version: number, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user decides what goes into the library");
  const o = s.db.get<any>("SELECT * FROM playbook_offers WHERE id = ?", id);
  if (!o) throw notFound("Playbook suggestion");
  if (o.status !== "pending") throw conflict(`Already ${o.status}`);
  const p = getPlaybook(s, o.project_id, o.playbook_id);
  if (approve && p.version !== version) throw conflict("The playbook changed while you were reading it. Look at it again first.");
  return s.db.tx(() => {
    s.db.run("UPDATE playbook_offers SET status = ?, version = ?, decided_at = ? WHERE id = ?", approve ? "approved" : "rejected", p.version, now(), id);
    if (approve) publishPlaybook(s, o.project_id, o.playbook_id, a);
    s.log(a, o.project_id, "playbook.offer_decided", { type: "playbook", id: p.id }, { approved: approve });
    s.emit({ topic: "team", project_id: null });
    return { status: approve ? "approved" : "rejected" };
  });
}

/** User only. */
export function deletePlaybook(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete playbooks");
  const p = getPlaybook(s, projectId, id);
  s.db.run("DELETE FROM playbooks WHERE id = ?", id);
  s.log(a, projectId, "playbook.delete", { type: "playbook", id }, { title: p.title, scope: p.scope });
  s.emit({ topic: "team", project_id: projectId });
  return { ok: true };
}

/** Compact list for agents (full text with playbook_get). */
export const playbookBrief = (p: Playbook) => ({ id: p.id, title: p.title, applies_to: p.applies_to, scope: p.scope, uses: p.uses, version: p.version, updated_at: p.updated_at });
