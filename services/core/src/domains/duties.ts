// Duties: what the rules say must exist, checked from what's really there (boards, files, artifacts,
// messages), so it doesn't matter what an agent says about it. Two moments per plan:
//   - agreed: the agent who proposed it makes a Canvas board;
//   - every task done: Brimtail starts that agent with the wrap-up list (README, screenshots, playbook,
//     progress, final summary). The final summary isn't accepted until the rest is there.
// plans.wrap_up: NULL = not tracked (older or cancelled plans), open, asked (list sent), done.
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "@brimtail/shared-types";
import { json, now } from "../db.js";
import { SYSTEM, type Studio } from "../studio.js";
import { sendMessage } from "./messages.js";
import { walkProject } from "./snapshots.js";
import { projectRuleSetId, resolveSections } from "./ruleSets.js";
import { createDecision, unavailableReason } from "./team.js";
import { getAccess } from "./library.js";

/** Where agents put test files that aren't part of the project. Brimtail empties it. */
export const TEMP_DIR = ".brimtail-temp";
/** Times Brimtail sends an agent back for the same plan before telling the user instead. */
const MAX_FOLLOW_UPS = 2;

export interface Duty {
  rule: string;
  text: string;
}
interface TrackedPlan {
  id: string;
  project_id: string;
  title: string;
  proposed_by: string;
  created_at: string;
  created_task_ids: string;
  wrap_up: string;
}

const NAME: Record<string, string> = { claude: "Claude", codex: "Codex" };
const VISUAL = ["frontend", "design", "ui", "image_generation", "3d_modeling", "animation", "level_design", "vfx", "rigging"];
const other = (a: AgentId): AgentId => (a === "claude" ? "codex" : "claude");

function tracked(s: Studio, projectId: string): TrackedPlan[] {
  return s.db.all<any>("SELECT id, project_id, title, proposed_by, created_at, created_task_ids, wrap_up FROM plans WHERE project_id = ? AND status = 'agreed' AND wrap_up IN ('open','asked') ORDER BY created_at", projectId);
}

/** Who wraps a plan up: the agent who proposed it, or the other one while that agent is away. */
function ownerOf(s: Studio, p: TrackedPlan): AgentId {
  const a: AgentId = p.proposed_by === "codex" ? "codex" : "claude";
  return unavailableReason(s, p.project_id, a) && !unavailableReason(s, p.project_id, other(a)) ? other(a) : a;
}

/** Only what your rules ask for: delete the section from the project's rule set and it isn't enforced. */
function ruled(s: Studio, projectId: string, key: "canvas" | "finish"): boolean {
  try {
    return resolveSections(s, projectRuleSetId(s, projectId)).some((x) => x.key === key && x.body.trim());
  } catch {
    return true;
  }
}

function planTasks(s: Studio, p: TrackedPlan) {
  const ids = json<string[]>(p.created_task_ids, []);
  return ids.map((id) => s.db.get<{ status: string; skill_area: string | null; kind: string }>("SELECT status, skill_area, kind FROM tasks WHERE id = ? AND project_id = ?", id, p.project_id)).filter((t): t is NonNullable<typeof t> => !!t);
}

const hasBoard = (s: Studio, p: TrackedPlan) =>
  !ruled(s, p.project_id, "canvas") ||
  !!s.db.get("SELECT 1 FROM canvases WHERE project_id = ? AND created_by IN ('claude','codex') AND updated_at >= ?", p.project_id, p.created_at);

const boardDuty = (p: TrackedPlan): Duty => ({
  rule: "plan_board",
  text: `Make the Canvas board for "${p.title}" (canvas_create, through tools_use): its milestones and tasks as cards, joined with labelled arrows.`,
});

const NO_README = /\b(no|without( an?)?|skip( the)?|(do not|don['’]?t) (write|make|create|add|need|want)( me)?( an?| any| the)?) readme\b/i;
const NO_EXTRA = /\b(no|without|(do not|don['’]?t) (make|create|add|do|start)( any)?) (other|extra|more|additional) (new )?(tasks?|files?|work|docs|documents?)\b|\bnothing (else|extra)\s*([.!,;]|$)/im;

/** You asked for this job without a README, or without anything extra: your words win over the list. */
export function userSaidNoReadme(s: Studio, p: { project_id: string; created_at: string }): boolean {
  const said = [
    s.db.get<{ requirements: string }>("SELECT requirements FROM projects WHERE id = ?", p.project_id)?.requirements ?? "",
    // Since the plan before this one: what you wrote about this job.
    ...s.db
      .all<{ body: string }>("SELECT body FROM messages WHERE project_id = ? AND sender = 'user' AND created_at > COALESCE((SELECT MAX(created_at) FROM plans WHERE project_id = ? AND status = 'agreed' AND created_at < ?), '') ORDER BY created_at", p.project_id, p.project_id, p.created_at)
      .map((m) => m.body),
  ];
  let no = false;
  for (const t of said) {
    if (NO_README.test(t)) no = true;
    else if (/\breadme\b/i.test(t)) no = false; // asked for after all
    else if (NO_EXTRA.test(t)) no = true;
  }
  return no;
}

/** What's still missing before a finished plan counts as wrapped up (the final summary comes last). */
function wrapUpMissing(s: Studio, p: TrackedPlan): Duty[] {
  const out: Duty[] = [];
  if (!hasBoard(s, p)) out.push(boardDuty(p));
  const root = s.db.get<{ root_path: string | null }>("SELECT root_path FROM projects WHERE id = ?", p.project_id)?.root_path;
  const since = Date.parse(p.created_at);
  const shots: string[] = [];
  if (root && fs.existsSync(root)) {
    let readme = 0;
    try {
      const f = fs.readdirSync(root).find((x) => /^readme(\.(md|txt|rst))?$/i.test(x));
      if (f) readme = fs.readFileSync(path.join(root, f), "utf8").trim().length;
    } catch {}
    if (readme < 150 && !userSaidNoReadme(s, p)) out.push({ rule: "readme", text: "Write README.md in the project folder: what it is, how to open or run it, and how to test it." });
    walkProject(root, (rel, _abs, st) => {
      if (/\.(png|jpe?g|webp)$/i.test(rel) && /screen|preview|shot|capture/i.test(rel) && st.mtimeMs >= since) shots.push(rel);
    });
  }
  const shared = (kinds: string) => !!s.db.get(`SELECT 1 FROM artifacts WHERE project_id = ? AND updated_at >= ? ${kinds}`, p.project_id, p.created_at);
  if (shots.length) {
    if (!shared("AND kind IN ('image','mockup','screenshot')"))
      out.push({ rule: "share_screenshots", text: `Share the screenshots with the user (artifact_share, kind screenshot): ${shots.slice(0, 5).join(", ")}.` });
  } else if (planTasks(s, p).some((t) => t.status === "completed" && VISUAL.includes(t.skill_area ?? "")) && !shared(""))
    out.push({ rule: "share_screenshots", text: "Share a screenshot of the result (artifact_share, kind screenshot). If neither of you can take one, share a short note (kind document) saying so." });
  if (!s.db.get("SELECT 1 FROM playbooks WHERE created_by IN ('claude','codex') AND updated_at >= ? AND (project_id = ? OR project_id IS NULL)", p.created_at, p.project_id))
    out.push({ rule: "playbook", text: "Save a playbook of what worked and who did what best (playbook_save). Would it help other projects too? Then also suggest it (playbook_suggest)." });
  if (!s.db.get("SELECT 1 FROM activity_logs WHERE project_id = ? AND action = 'tool.project_update_progress' AND created_at >= ? AND json_extract(details, '$.ok') = 1", p.project_id, p.created_at))
    out.push({ rule: "progress", text: "Update the project's progress (project_update_progress)." });
  return out;
}

const SUMMARY: Duty = { rule: "final_summary", text: 'Then send the user the final summary (agent_send_message to "user", kind "completion").' };

const list = (d: Duty[]) => d.map((x) => `- ${x.text}`).join("\n");

/** A task ended: when it was a plan's last one, its proposer is started with the wrap-up list. */
export function checkPlansFinished(s: Studio, projectId: string) {
  for (const p of tracked(s, projectId)) {
    if (p.wrap_up !== "open") continue;
    const ts = planTasks(s, p);
    if (!ts.length || ts.some((t) => !["completed", "cancelled", "failed"].includes(t.status)) || !ts.some((t) => t.status === "completed")) continue;
    if (!ruled(s, projectId, "finish")) {
      s.db.run("UPDATE plans SET wrap_up = 'done' WHERE id = ?", p.id);
      continue;
    }
    s.db.run("UPDATE plans SET wrap_up = 'asked' WHERE id = ?", p.id);
    const missing = wrapUpMissing(s, p);
    sendMessage(
      s,
      projectId,
      {
        recipient: ownerOf(s, p),
        kind: "task_assignment",
        body: `Every task of "${p.title}" is done. Wrap it up now. Brimtail checks each of these and only accepts the final summary once the rest is there:\n${list([...missing, SUMMARY])}${userSaidNoReadme(s, p) ? "\nThe user didn't want a README or anything extra: don't make other files or tasks for this." : ""}`,
        metadata: { plan_id: p.id, wrap_up: true },
      },
      SYSTEM,
    );
  }
}

/** The final summary (kind completion): refused while something on the wrap-up list is missing. */
export function finalSummaryBlockers(s: Studio, projectId: string): Duty[] {
  return tracked(s, projectId).flatMap((p) => {
    if (p.wrap_up === "asked") return wrapUpMissing(s, p);
    if (!ruled(s, projectId, "finish")) return [];
    // Work or a review is still going: the summary would tell the user it's finished when it isn't.
    const open = json<string[]>(p.created_task_ids, [])
      .map((id) => s.db.get<{ title: string; status: string }>("SELECT title, status FROM tasks WHERE id = ? AND project_id = ?", id, projectId))
      .filter((t) => t && !["completed", "cancelled", "failed"].includes(t.status));
    return open.length
      ? [{ rule: "final_summary", text: `"${p.title}" isn't finished: ${open.map((t) => `"${t!.title}" (${t!.status.replace(/_/g, " ")})`).join(", ")}. For news about something else, send a normal message (kind message).` }]
      : [];
  });
}

/** Is a finished plan waiting for its final summary? */
export const wrappingUp = (s: Studio, projectId: string) => tracked(s, projectId).some((p) => p.wrap_up === "asked");

/** The final summary was accepted. */
export function finalSummarySent(s: Studio, projectId: string) {
  const n = Number(s.db.run("UPDATE plans SET wrap_up = 'done' WHERE project_id = ? AND status = 'agreed' AND wrap_up = 'asked'", projectId).changes);
  if (n) {
    s.emit({ topic: "team", project_id: projectId });
    offerLibrary(s, projectId);
  }
}

/** What this agent still owes for its plans. since = skip a board for a plan only agreed after this (it had no chance yet). */
export function owed(s: Studio, projectId: string, agent: AgentId, since?: string): Duty[] {
  return tracked(s, projectId)
    .filter((p) => ownerOf(s, p) === agent)
    .filter((p) => !since || p.wrap_up !== "open" || (s.db.get<{ t: string | null }>("SELECT MAX(created_at) AS t FROM activity_logs WHERE project_id = ? AND action = 'plan.agreed' AND target_id = ?", projectId, p.id)?.t ?? "") < since)
    .flatMap((p) => (p.wrap_up === "asked" ? [...wrapUpMissing(s, p), SUMMARY] : hasBoard(s, p) ? [] : [boardDuty(p)]));
}

/**
 * A run ended with duties left: the agent is started again with the list. After MAX_FOLLOW_UPS for
 * the same plan and stage, Brimtail stops asking and tells the user what's missing instead.
 */
export function followUp(s: Studio, projectId: string, agent: AgentId) {
  for (const p of tracked(s, projectId)) {
    if (ownerOf(s, p) !== agent) continue;
    const missing = p.wrap_up === "asked" ? [...wrapUpMissing(s, p), SUMMARY] : hasBoard(s, p) ? [] : [boardDuty(p)];
    if (!missing.length) continue;
    const stage = p.wrap_up;
    const sent = s.db.get<{ n: number }>("SELECT COUNT(*) n FROM messages WHERE project_id = ? AND sender = 'system' AND json_extract(metadata, '$.follow_up') = ?", projectId, `${p.id}:${stage}`)?.n ?? 0;
    if (sent >= MAX_FOLLOW_UPS) {
      // The board is asked for again with the wrap-up list; a wrap-up that never got done is reported.
      if (stage === "asked") {
        s.db.run("UPDATE plans SET wrap_up = 'done' WHERE id = ?", p.id);
        s.notify(projectId, "approval_required", `Not finished: ${p.title}`, `${NAME[agent]} was sent back ${MAX_FOLLOW_UPS} times and still left out:\n${list(missing)}`, "warning");
      }
      continue;
    }
    sendMessage(
      s,
      projectId,
      { recipient: agent, kind: "task_assignment", body: `Still to do for "${p.title}" (the rules ask for it), so do it now:\n${list(missing)}`, metadata: { plan_id: p.id, wrap_up: true, follow_up: `${p.id}:${stage}` } },
      SYSTEM,
    );
  }
}

/** Once per project: its first finished plan left lessons worth sharing, but the Shared Library is off. */
function offerLibrary(s: Studio, projectId: string) {
  try {
    if (getAccess(s, projectId) !== "off" || s.db.get("SELECT 1 FROM decisions WHERE project_id = ? AND ref_type = 'library'", projectId)) return;
    createDecision(
      s,
      projectId,
      {
        kind: "other",
        title: "Share what was learned here?",
        question: "The Shared Library is off for this project, so your other projects can't use what the agents learned here, and this one can't use theirs. Turn it on? It all stays on this PC.",
        options: [
          { label: "Turn it on", description: "This project shares its lessons and can use the others'." },
          { label: "Keep it off", description: "You can change this any time in Library, Access." },
        ],
        ref_type: "library",
        ref_id: projectId,
      },
      SYSTEM,
    );
  } catch (e) {
    console.error("[core] library offer failed:", e);
  }
}

/** Agents' own test leftovers. Only ever this one folder, and never through a link. */
export function emptyTemp(s: Studio, projectId: string): boolean {
  const root = s.db.get<{ root_path: string | null }>("SELECT root_path FROM projects WHERE id = ?", projectId)?.root_path;
  if (!root) return false;
  const dir = path.join(root, TEMP_DIR);
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    s.log(SYSTEM, projectId, "temp.emptied", null, { at: now() });
    return true;
  } catch {
    return false;
  }
}
