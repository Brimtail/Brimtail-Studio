import { clearReviewAlert, closeReviewQuestions, reviewSettled } from "./reviewQuestions.js";
// Team collaboration: the agents organize themselves, Brimtail enforces the rules.
//   - capability cards: each agent says what it can do (self-reported), at the start of new work
//   - plans: one agent proposes roles + tasks, the other agrees or asks for changes; tasks are
//     created only when both agree (and, if the user wants, after the user approves too)
//   - review findings: structured, each answered by the author; blocking ones must be dealt with
//     before approval, and an approval goes stale if the reviewed files change afterwards
//   - decisions: questions for the user (disagreements, missing requirements, risky actions)
//   - scorecards: each completed task scored from evidence, rolled up per agent and skill
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AgentId,
  CapabilityCard,
  CapabilityTool,
  CollabSettings,
  Decision,
  DecisionKind,
  FindingSeverity,
  Ability,
  Plan,
  PlanCheck,
  PlanMilestone,
  PlanTask,
  ReviewFinding,
  Scorecard,
  Task,
  TrackRecord,
} from "@brimtail/shared-types";
import { getDetected } from "../cliIntrospect.js";
import { ABILITY_WORDS, agentAbilities } from "../abilities.js";
import { AGENT_IDS, FINDING_SEVERITIES } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { SYSTEM, USER, type Actx, type Studio } from "../studio.js";
import { getProject, updateProject } from "./projects.js";
import { createMemory } from "./memories.js";
import { setAccess } from "./library.js";
import { addEvent, cancelTask, completeReviewTasks, createTask, getTask, handOffTask, listTasks, notifyLookChosen, notifyUnblocked, recordReview, updateTask } from "./tasks.js";
import { currentConversation, sendMessage } from "./messages.js";
import { answerUndo } from "./undoWork.js";
import { renderRules } from "./ruleSets.js";
import { limitEndsAt, usageStatus } from "./usage.js";
import { agentSkillOff, agentSkillOn, findSkill, hasOwnSkill, noteWanted, projectSkills, reviewSkill, skillGet, whyLocked } from "./skills.js";

/** The project folder's CLAUDE.md / AGENTS.md already has the Brimtail rules block (checked directly, no import loop). */
const rulesInFile = (s: Studio, projectId: string) => {
  try {
    const root = getProject(s, projectId).root_path;
    return !!root && ["CLAUDE.md", "AGENTS.md"].some((f) => fs.existsSync(path.join(root, f)) && fs.readFileSync(path.join(root, f), "utf8").includes("brimtail-studio rules"));
  } catch {
    return false;
  }
};
import { learnedFor, learnFromAnswer, learnFromFindings, learnFromPlanResponse } from "./learning.js";

const NAME: Record<string, string> = { claude: "Claude", codex: "Codex", user: "You", system: "Brimtail" };
const other = (a: AgentId): AgentId => (a === "codex" ? "claude" : "codex");
const isAgentActor = (a: Actx): a is Actx & { actor: AgentId } => (AGENT_IDS as readonly string[]).includes(a.actor);

// ---------------- settings ----------------

export const DEFAULT_COLLAB: CollabSettings = { approval_policy: "risky_only", max_planning_rounds: 5, max_review_rounds: 3, capability_checkin: true, chat_activity: "all" };

export function getCollabSettings(s: Studio, projectId: string): CollabSettings {
  return { ...DEFAULT_COLLAB, ...((getProject(s, projectId).settings as any)?.collaboration ?? {}) };
}

export function updateCollabSettings(s: Studio, projectId: string, patch: Partial<CollabSettings>, a: Actx = USER): CollabSettings {
  if (a.actor !== "user") throw forbidden("Only the user can change collaboration settings");
  const p = getProject(s, projectId);
  const next = { ...getCollabSettings(s, projectId), ...patch };
  if (!["approve_plans", "risky_only", "autonomous"].includes(next.approval_policy)) throw invalid("Unknown approval policy");
  if (!["off", "key", "all"].includes(next.chat_activity)) throw invalid("Chat activity must be off, key or all");
  for (const k of ["max_planning_rounds", "max_review_rounds"] as const)
    if (!Number.isInteger(next[k]) || next[k] < 1 || next[k] > 20) throw invalid("Round limits must be 1-20");
  updateProject(s, projectId, { settings: { ...p.settings, collaboration: next } }, a);
  s.emit({ topic: "team", project_id: projectId });
  return next;
}

// ---------------- the protocol agents follow ----------------

export const POLICY_TEXT: Record<CollabSettings["approval_policy"], string> = {
  approve_plans: "The user approves every plan you both agree on before work starts (Brimtail asks them). Also ask the user (agent_request_decision) before risky actions.",
  risky_only: "Agreed plans start right away. Ask the user (agent_request_decision) before risky actions: deleting or overwriting important files, adding dependencies or services, security-sensitive changes, or anything hard to undo.",
  autonomous: "Agreed plans start right away and you may act within your permissions without asking, except for anything destructive or that costs money.",
};

/** The teamwork rules, given to agents in managed runs, in project context and in the rules file. */
export function collaborationProtocol(c: CollabSettings = DEFAULT_COLLAB): string[] {
  return [
    "Teamwork: you and the other agent organize yourselves; nobody has a fixed role. Brimtail enforces the rules.",
    ...(c.capability_checkin
      ? [
          "- New objective: share what you can really do (agent_share_capabilities), then read both agents' abilities and track records (agent_get_capabilities). Brimtail takes no plan or answer from you until your card is shared. If a playbook fits (playbook_list), start from it.",
          "- Split the work by those abilities and results, not habit, and say why. Brimtail blocks a plan that gives a task to an agent lacking an ability the other has. When each of you is better at a part of a job, split it into steps.",
          "- For a look the user described (models, art, UI), the agent with image generation makes concepts and asks with concept_request_approval. Only work that depends on the look waits for the user to choose a design or say Looks good. Start independent work in parallel, such as logic and tests.",
        ]
      : []),
    "- One plan per objective: check collaboration.active_plans first, and answer a plan that's already there instead of proposing a second. One of you proposes (plan_propose), the other agrees or asks for specific changes (plan_respond); tasks are created once you both agree.",
    "- A plan has milestones, each with a done_when gate (the first a small working slice), and tasks with a deliverable, acceptance criteria, needs, why, size and skill_area. List anything to install in installs: the user approves it.",
    "- The other agent is away (Brimtail says so)? Give it nothing: do the work yourself. agent_request_review then waits for it when it's back within a few hours, and otherwise goes to the user (Brimtail tells you which).",
    "- A task you both worked on (one handed over after it was started): each of you checks all of it, both parts. Asking for the review is the owner's yes, approving is the other's: two yeses pass it. A no is a real fault in the work, and the task's owner fixes it. Who wrote what is never a reason to hold it back, and you don't ask the user to approve it.",
    "- Can't get a task right after real attempts? task_ask_for_help with what you tried; then carry on with your other tasks.",
    "- Before asking for review: fix every problem you know about (or say what you left and why) and rate your work honestly (task_self_assess).",
    "- Reviewing: findings with a severity, the file and a proposed fix (agent_submit_review). Push back when you have a real reason; agreement isn't proof, tests are.",
    "- Your work was reviewed: answer every finding (review_respond: fixed, or disputed with your reasons). Go back and forth until you agree on every point.",
    "- A review task (a task whose only job is reviewing; in a plan, set reviews) needs no claiming, rating or second review: it completes when the review is agreed.",
    "- Share what the other agent should see (screenshots, mockups, logs, diffs) with artifact_share; needs_review: false when it needs no decision. If you can't view images, say so instead of guessing.",
    "- Blender / Roblox Studio tools (blender_*, roblox_*), when the user turned them on: call bridge_status first and follow its rules.",
    "- Shared library, with contribute access: offer what would help other projects (library_contribute). Nothing else crosses between projects.",
    "- Objective done: Brimtail sends the agent who proposed the plan a wrap-up list (board, README, screenshots, playbook, progress). Do all of it, then send ONE final summary to the user (kind completion): it's refused until the rest is there.",
    `- Don't argue in circles: after ${c.max_planning_rounds} plan rounds or ${c.max_review_rounds} review rounds Brimtail asks the user to decide.`,
    `- ${POLICY_TEXT[c.approval_policy]} Never add paid services.`,
  ];
}

// ---------------- capability cards ----------------

function rowToCard(r: any): CapabilityCard {
  return { project_id: r.project_id, agent_id: r.agent_id, tools: json(r.tools, []), strengths: json(r.strengths, []), limitations: json(r.limitations, []), notes: r.notes, updated_at: r.updated_at };
}

export function shareCapabilities(
  s: Studio,
  projectId: string,
  input: { tools?: CapabilityTool[]; strengths?: string[]; limitations?: string[]; notes?: string },
  a: Actx & { actor: AgentId },
): CapabilityCard {
  const t = now();
  s.db.run(
    `INSERT INTO agent_capabilities (project_id, agent_id, session_id, tools, strengths, limitations, notes, updated_at) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(project_id, agent_id) DO UPDATE SET session_id=excluded.session_id, tools=excluded.tools, strengths=excluded.strengths,
       limitations=excluded.limitations, notes=excluded.notes, updated_at=excluded.updated_at`,
    projectId,
    a.actor,
    a.sessionId,
    JSON.stringify(input.tools ?? []),
    JSON.stringify(input.strengths ?? []),
    JSON.stringify(input.limitations ?? []),
    input.notes ?? "",
    t,
  );
  s.log(a, projectId, "team.capabilities", { type: "agent", id: a.actor }, { tools: input.tools?.length ?? 0 });
  s.emit({ topic: "team", project_id: projectId });
  return getCapabilities(s, projectId)[a.actor]!;
}

export function getCapabilities(s: Studio, projectId: string): Partial<Record<AgentId, CapabilityCard>> {
  const out: Partial<Record<AgentId, CapabilityCard>> = {};
  for (const r of s.db.all<any>("SELECT * FROM agent_capabilities WHERE project_id = ?", projectId)) out[r.agent_id as AgentId] = rowToCard(r);
  return out;
}

/** What an agent sees at kickoff: both cards plus both real track records. */
export function teamOverview(s: Studio, projectId: string) {
  const cards = getCapabilities(s, projectId);
  const records = trackRecords(s);
  const installed = getDetected(s);
  const abilities = agentAbilities(s, undefined, projectId);
  const out: Record<string, unknown> = {};
  for (const a of AGENT_IDS)
    out[a] = {
      // What it can really do, with the installed items that prove it. Plans are checked against this.
      abilities: (abilities[a] ?? []).map((x) => ({ ability: x.ability, from: x.from.slice(0, 3).map((f) => f.name) })),
      capabilities: cards[a] ?? null,
      capabilities_note: cards[a] ? "Self-reported by the agent." : "Not shared yet in this project.",
      // Found by Brimtail on this PC (from the CLI's own run report or its config folder): names only.
      installed: installed[a]
        ? {
            source: installed[a]!.source,
            detected_at: installed[a]!.detected_at,
            counts: { plugins: installed[a]!.plugins.length, skills: installed[a]!.skills.length, mcp_servers: installed[a]!.mcp_servers.length, tools: installed[a]!.tools.length },
            plugins: installed[a]!.plugins.slice(0, 15),
            skills: installed[a]!.skills.slice(0, 20),
            mcp_servers: installed[a]!.mcp_servers,
            note: "Lists trimmed to save usage; counts are complete.",
          }
        : null,
      track_record: records.filter((r) => r.agent_id === a),
      // Updated by itself from the skill journals: what it has learned and keeps getting wrong.
      learned: learnedFor(s, projectId, a),
    };
  return {
    agents: out,
    how_scores_work: SCORE_RULES,
    how_to_split: "Give each task to the agent whose abilities and track record fit it best. A task needing an ability only one agent has goes to that agent (Brimtail blocks a plan that ignores this). Split a job into steps when each agent is better at a different part (e.g. one models, the other animates).",
  };
}

/** The short version of teamOverview: what planning needs, in a few lines per agent. */
export function teamSummary(s: Studio, projectId: string) {
  const full = teamOverview(s, projectId) as any;
  const out: Record<string, unknown> = {};
  for (const a of AGENT_IDS) {
    const x = full.agents[a];
    const rec = (x.track_record as TrackRecord[]).filter((r) => r.tasks > 0);
    out[a] = {
      abilities: (x.abilities as { ability: string }[]).map((y) => y.ability),
      strengths: x.capabilities?.strengths?.slice(0, 6) ?? [],
      limits: x.capabilities?.limitations?.slice(0, 4) ?? [],
      track_record: rec.map((r) => `${r.skill_area}: ${r.tasks} task(s)${r.enough_data ? `, avg ${r.avg_score}` : ""}${r.trend != null ? `, trend ${r.trend > 0 ? "+" : ""}${r.trend}` : ""}`),
      keeps_getting_wrong: (x.learned?.skills ?? []).flatMap((k: any) => k.top_mistakes.slice(0, 2).map((m: any) => `${k.skill}: ${m.title}`)).slice(0, 4),
      card_shared: !!x.capabilities,
    };
  }
  const on = projectSkills(s, projectId);
  return {
    agents: out,
    project_skills: { claude: on.filter((k) => k.agents !== "codex").map((k) => k.name), codex: on.filter((k) => k.agents !== "claude").map((k) => k.name) },
    how_to_split: full.how_to_split,
    more: "skill_index has a line about each project skill; agent_get_capabilities with full: true lists everything installed.",
  };
}

// ---------------- plans ----------------

function rowToPlan(r: any): Plan {
  return {
    ...r,
    roles: json(r.roles, {}),
    tasks: json(r.tasks, []),
    milestones: json(r.milestones, []),
    checks: json(r.checks, []),
    responses: json(r.responses, []),
    created_task_ids: json(r.created_task_ids, []),
    finished: r.status === "agreed" && r.wrap_up === "done",
  };
}

/**
 * Brimtail's check of a plan, from evidence only (what each agent has installed and what it's for).
 * Blocking: a task needs an ability its agent doesn't have while the other agent does. Those must
 * be fixed (reassign, or split the task so each part goes to whoever can do it) before the plan
 * can be agreed. Gaps in the template (no deliverable, no "why", no milestone gate) are warnings.
 */
export function checkPlan(s: Studio, input: { tasks: PlanTask[]; milestones?: PlanMilestone[] }, away?: { agent: AgentId; why: string } | null, projectId?: string): PlanCheck[] {
  const ab = agentAbilities(s, undefined, projectId);
  const has = (agent: AgentId, need: Ability) => ab[agent]?.some((x) => x.ability === need) ?? false;
  const checks: PlanCheck[] = [];
  const milestones = input.milestones ?? [];
  const names = new Set(milestones.map((m) => m.name));
  input.tasks.forEach((t, i) => {
    if (t.reviews !== undefined) return; // review tasks: the reviewer is the other agent by rule
    const label = `Task ${i} "${t.title}"`;
    const other: AgentId = t.assigned_agent === "claude" ? "codex" : "claude";
    for (const need of t.needs ?? []) {
      if (!has(t.assigned_agent, need) && has(other, need)) {
        const ev = ab[other].find((x) => x.ability === need)!.from.map((f) => f.name).slice(0, 3).join(", ");
        // The agent that could do it is away: it can't be given to it, so you decide with that in mind.
        if (away?.agent === other) {
          checks.push({ level: "warning", task: i, text: `${label} needs ${ABILITY_WORDS[need]}, which only ${NAME[other]} has (${ev}), and ${NAME[other]} is away (${away.why}). ${NAME[t.assigned_agent]} does what it can without it.` });
          continue;
        }
        checks.push({
          level: "blocking",
          task: i,
          text: `${label} needs ${ABILITY_WORDS[need]}: ${NAME[other]} has it (${ev}) and ${NAME[t.assigned_agent]} doesn't. Give it to ${NAME[other]}, or split it so each part goes to whoever can do it.`,
        });
      }
    }
    if (!t.needs?.length) checks.push({ level: "warning", task: i, text: `${label}: say which abilities it needs (needs), so Brimtail can check who's better placed.` });
    if (!t.deliverable?.trim()) checks.push({ level: "warning", task: i, text: `${label}: say what it produces (deliverable).` });
    if (!t.why?.trim()) checks.push({ level: "warning", task: i, text: `${label}: say why ${NAME[t.assigned_agent]}, with evidence (why).` });
    if (t.milestone && names.size && !names.has(t.milestone)) checks.push({ level: "warning", task: i, text: `${label}: milestone "${t.milestone}" isn't one of the plan's milestones.` });
    if (t.installs?.length) checks.push({ level: "warning", task: i, text: `${label} installs or downloads ${t.installs.join(", ")}: the user approves this before work starts.` });
  });
  for (const m of milestones) if (!m.done_when?.trim()) checks.push({ level: "warning", text: `Milestone "${m.name}" has no "done when" gate.` });
  if (input.tasks.length >= 6 && !milestones.length)
    checks.push({ level: "warning", text: "Group the tasks into milestones, each with a \"done when\" gate; make the first one a small working (playable) slice before mass content." });
  if (!away) checks.push(...checkWaiting(input.tasks));
  return checks;
}

/** Plans that make the agents take turns: one has nothing to do, or has to wait before it can start. */
function checkWaiting(tasks: PlanTask[]): PlanCheck[] {
  // Every task a task waits for, directly or through others (safe with loops).
  // A review step also waits for the work it reviews, stated in depends_on or not.
  const waitsFor = (i: number) => [...(tasks[i]?.depends_on ?? []), ...(tasks[i]?.reviews === undefined ? [] : [tasks[i].reviews!])];
  const before = (i: number, seen = new Set<number>()) => {
    for (const d of waitsFor(i)) if (!seen.has(d)) before(d, seen.add(d));
    return seen;
  };
  const work = tasks.map((_, i) => i).filter((i) => tasks[i].reviews === undefined);
  if (work.length < 2) return [];
  const checks: PlanCheck[] = [];
  for (const agent of AGENT_IDS) {
    const other: AgentId = agent === "claude" ? "codex" : "claude";
    const own = work.filter((i) => tasks[i].assigned_agent === agent);
    if (!own.length) checks.push({ level: "warning", text: `${NAME[agent]} has nothing to do in this plan: give it work that can run at the same time.` });
    else if (own.every((i) => [...before(i)].some((d) => tasks[d]?.assigned_agent === other)))
      checks.push({ level: "warning", text: `${NAME[agent]} can't start until ${NAME[other]} has finished something: add a task it can do meanwhile, or drop a depends_on that doesn't need the other's result.` });
  }
  const depth = new Map<number, number>();
  const length = (i: number, path = new Set<number>()): number => {
    if (path.has(i)) return 0;
    if (!depth.has(i)) {
      path.add(i);
      // Only work counts; review steps are passed through.
      depth.set(i, (tasks[i]?.reviews === undefined ? 1 : 0) + Math.max(0, ...waitsFor(i).map((d) => length(d, path))));
      path.delete(i);
    }
    return depth.get(i)!;
  };
  const longest = Math.max(...work.map((i) => length(i)));
  if (longest >= 3 && longest >= work.length * 0.75)
    checks.push({ level: "warning", text: `${longest} of ${work.length} tasks run one after another: only make a task wait when it needs the other's result.` });
  return checks;
}

export function getPlan(s: Studio, projectId: string, id: string): Plan {
  const r = s.db.get("SELECT * FROM plans WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Plan not found");
  return rowToPlan(r);
}

export function listPlans(s: Studio, projectId: string, opts: { activeOnly?: boolean } = {}): Plan[] {
  return s.db
    .all("SELECT * FROM plans WHERE project_id = ? ORDER BY created_at DESC LIMIT 100", projectId)
    .map(rowToPlan)
    .filter((p) => !opts.activeOnly || ["proposed", "changes_requested", "needs_user"].includes(p.status));
}

function checkPlanTasks(tasks: PlanTask[]) {
  if (!tasks.length) throw invalid("A plan needs at least one task");
  tasks.forEach((t, i) => {
    if (!t.title?.trim()) throw invalid(`Task ${i + 1} needs a title`);
    if (!(AGENT_IDS as readonly string[]).includes(t.assigned_agent)) throw invalid(`Task ${i + 1}: assigned_agent must be claude or codex`);
    if (!t.acceptance_criteria?.length) throw invalid(`Task ${i + 1} ("${t.title}") needs acceptance criteria`);
    for (const d of t.depends_on ?? []) if (!Number.isInteger(d) || d < 0 || d >= tasks.length || d === i) throw invalid(`Task ${i + 1}: depends_on must list other task numbers in this plan (0-based)`);
    if (t.reviews !== undefined && (!Number.isInteger(t.reviews) || t.reviews < 0 || t.reviews >= tasks.length || t.reviews === i)) throw invalid(`Task ${i + 1}: reviews must be the number of another task in this plan (0-based)`);
    if (t.reviews !== undefined && tasks[t.reviews].assigned_agent === t.assigned_agent) throw invalid(`Task ${i + 1}: a review task goes to the other agent, not the one doing the work`);
  });
}

/** The check's findings, short, for the plan message. */
const checkSummary = (checks: PlanCheck[]) => {
  const b = checks.filter((c) => c.level === "blocking");
  const w = checks.filter((c) => c.level === "warning");
  if (!b.length && !w.length) return "";
  return ` Brimtail's check: ${b.length ? `${b.length} to fix before it can be agreed (${b.map((c) => c.text).join(" ")})` : "nothing blocking"}${w.length ? `; ${w.length} gap(s) in the plan, see plan_get` : ""}.`;
};

const planSummary = (p: Plan) =>
  `${p.title} (round ${p.round}). ${p.tasks.length} task(s): ${p.tasks.map((t) => `${t.title} → ${NAME[t.assigned_agent]}`).join("; ")}.`;

/** An open plan older than this (no activity) no longer blocks a new proposal. */
const OPEN_PLAN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** With the skills check-in on, an agent shares its card before it plans. */
function requireCard(s: Studio, projectId: string, a: Actx) {
  if (!isAgentActor(a) || !getCollabSettings(s, projectId).capability_checkin) return;
  if (!s.db.get("SELECT 1 FROM agent_capabilities WHERE project_id = ? AND agent_id = ?", projectId, a.actor))
    throw conflict("Share your skill card first (agent_share_capabilities), then read the other agent's (agent_get_capabilities). Plans are split by real skills.");
}

export function proposePlan(
  s: Studio,
  projectId: string,
  input: { title: string; objective?: string; approach?: string; roles?: Partial<Record<AgentId, string>>; tasks: PlanTask[]; milestones?: PlanMilestone[]; supersedes?: string },
  a: Actx,
): Plan {
  if (!input.title?.trim()) throw invalid("A plan needs a title");
  requireCard(s, projectId, a);
  checkPlanTasks(input.tasks);
  // Solo mode: nothing goes to an agent that can't work, not even the reviews (you do those).
  const awayWhy = isAgentActor(a) ? unavailableReason(s, projectId, other(a.actor)) : null;
  if (awayWhy && isAgentActor(a)) {
    const theirs = input.tasks.map((t, i) => ({ t, i })).filter((x) => x.t.assigned_agent !== a.actor);
    if (theirs.length)
      throw conflict(
        `${NAME[other(a.actor)]} is away (${awayWhy}), so it can't be given work: ${theirs.map((x) => `task ${x.i} "${x.t.title}"`).join(", ")}. Propose the plan again with every task assigned to you, and leave out review tasks: the user reviews your work instead (agent_request_review sends it to them).`,
      );
  }
  const checks = checkPlan(s, input, awayWhy && isAgentActor(a) ? { agent: other(a.actor), why: awayWhy } : null, projectId);
  const c = getCollabSettings(s, projectId);
  let round = 1;
  if (input.supersedes) {
    const old = getPlan(s, projectId, input.supersedes);
    if (!["proposed", "changes_requested"].includes(old.status)) throw conflict(`That plan is ${old.status}; it can't be revised`);
    round = old.round + 1;
    s.db.run("UPDATE plans SET status = 'superseded', updated_at = ? WHERE id = ?", now(), old.id);
  } else {
    // One plan at a time: if both agents propose at once, the second one is told to answer the first.
    const since = new Date(Date.now() - OPEN_PLAN_WINDOW_MS).toISOString();
    const open = s.db.get<{ id: string; title: string; proposed_by: string }>(
      "SELECT id, title, proposed_by FROM plans WHERE project_id = ? AND status IN ('proposed','changes_requested','needs_user') AND updated_at >= ? ORDER BY created_at LIMIT 1",
      projectId,
      since,
    );
    if (open)
      throw conflict(
        open.proposed_by === a.actor
          ? `You already have an open plan "${open.title}" (${open.id}). Revise it with plan_propose and supersedes: "${open.id}" instead of starting a second one.`
          : `${NAME[open.proposed_by] ?? open.proposed_by} already proposed "${open.title}" (${open.id}). Read it with plan_get and answer with plan_respond (agree, or request changes) instead of proposing a second plan.`,
      );
  }
  const id = newId("pln");
  const t = now();
  const escalate = round > c.max_planning_rounds;
  s.db.run(
    "INSERT INTO plans (id, project_id, title, objective, approach, roles, tasks, milestones, checks, status, proposed_by, round, supersedes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id,
    projectId,
    input.title.trim(),
    input.objective ?? "",
    input.approach ?? "",
    JSON.stringify(input.roles ?? {}),
    JSON.stringify(input.tasks),
    JSON.stringify(input.milestones ?? []),
    JSON.stringify(checks),
    escalate ? "needs_user" : "proposed",
    a.actor,
    round,
    input.supersedes ?? null,
    t,
    t,
  );
  const plan = getPlan(s, projectId, id);
  s.log(a, projectId, "plan.propose", { type: "plan", id }, { round });
  if (escalate) {
    createDecision(
      s,
      projectId,
      {
        kind: "disagreement",
        title: `Settle the plan: ${plan.title}`,
        question: `Claude and Codex went ${c.max_planning_rounds} rounds without agreeing on a plan. Approve the latest version, or tell them what to change.`,
        context: `Latest proposal by ${NAME[a.actor] ?? a.actor}: ${planSummary(plan)}\nApproach: ${plan.approach}`,
        options: [{ label: "Approve this plan" }, { label: "Request changes" }],
        ref_type: "plan",
        ref_id: id,
      },
      SYSTEM,
    );
  } else if (isAgentActor(a)) {
    sendMessage(
      s,
      projectId,
      { saved: true, recipient: other(a.actor), kind: "plan", body: `Plan proposed: ${planSummary(plan)}${checkSummary(checks)} Read it with plan_get("${id}") and answer with plan_respond.`, metadata: { plan_id: id } },
      a,
    );
    // Solo mode: the other agent can't answer (out of usage or switched off), so you approve in its place.
    const away = unavailableReason(s, projectId, other(a.actor));
    if (away && !(checks ?? []).some((c: PlanCheck) => c.level === "blocking")) {
      s.db.run("UPDATE plans SET status = 'needs_user' WHERE id = ?", id);
      createDecision(
        s,
        projectId,
        {
          kind: "plan_approval",
          title: `Approve plan: ${plan.title}`,
          question: `${NAME[other(a.actor)]} can't answer right now (${away}), so you decide in its place. Start this plan? ${NAME[a.actor]} will do the work alone, and you approve each finished task.`,
          context: `${planSummary(plan)}\nApproach: ${plan.approach}`,
          options: [{ label: "Approve this plan" }, { label: "Request changes" }],
          ref_type: "plan",
          ref_id: id,
        },
        SYSTEM,
      );
      return getPlan(s, projectId, id);
    }
  }
  s.emit({ topic: "team", project_id: projectId });
  return plan;
}

/** Why an agent can't take part right now (out of usage, or switched off in managed mode), or null. */
export function unavailableReason(s: Studio, projectId: string, agent: AgentId): string | null {
  const managed = (getProject(s, projectId).settings as any)?.managed;
  if (managed?.enabled && managed?.agents && managed.agents[agent] === false) return "it's switched off for this project";
  const st = usageStatus(s, agent);
  if (st.level === "limit_reached") return "it's out of usage";
  return null;
}

/**
 * You cancel a plan. Not agreed yet: it stops counting as the open plan and its "waiting for you"
 * question goes away. Already agreed: every task of it that isn't finished is cancelled too (finished
 * ones stay). The agents are told next time they look (it doesn't wake them).
 */
export function cancelPlan(s: Studio, projectId: string, id: string, a: Actx = USER, opts: { notes?: string; stopping?: boolean } = {}): Plan {
  if (a.actor !== "user") throw forbidden("Only the user cancels plans");
  const p = getPlan(s, projectId, id);
  if (!["proposed", "changes_requested", "needs_user", "agreed"].includes(p.status)) throw conflict(`This plan is ${p.status.replace("_", " ")}, so there's nothing to cancel`);
  const unfinished = p.created_task_ids
    .map((tid) => s.db.get<{ id: string; status: string; assigned_agent: AgentId | null }>("SELECT id, status, assigned_agent FROM tasks WHERE id = ? AND project_id = ?", tid, projectId))
    .filter((t): t is NonNullable<typeof t> => !!t && !["completed", "cancelled", "failed"].includes(t.status));
  if (p.status === "agreed" && !unfinished.length) throw conflict("Every task of this plan is already finished or cancelled");
  s.db.run("UPDATE plans SET wrap_up = NULL WHERE id = ?", id); // cancelled: nothing to wrap up
  for (const t of unfinished) {
    cancelTask(s, projectId, t.id, `You cancelled the plan "${p.title}"`, a);
    s.db.run("UPDATE decisions SET status = 'cancelled', answered_at = ? WHERE project_id = ? AND ref_type IN ('task','task_review') AND ref_id = ? AND status = 'open'", now(), projectId, t.id);
  }
  for (const t of unfinished) notifyUnblocked(s, projectId, t.id); // tasks outside the plan that waited on one of these
  const responses = [...p.responses, { agent: "user", verdict: "reject", notes: opts.notes?.trim() || "Cancelled by you", at: now() }];
  s.db.run("UPDATE plans SET status = 'rejected', responses = ?, updated_at = ? WHERE id = ?", JSON.stringify(responses), now(), id);
  s.db.run("UPDATE decisions SET status = 'cancelled', answered_at = ? WHERE project_id = ? AND ref_type = 'plan' AND ref_id = ? AND status = 'open'", now(), projectId, id);
  const proposer = (AGENT_IDS as readonly string[]).includes(p.proposed_by) ? (p.proposed_by as AgentId) : null;
  const tell = new Set([proposer, ...unfinished.map((t) => t.assigned_agent)].filter((x): x is AgentId => !!x));
  for (const to of tell)
    sendMessage(
      s,
      projectId,
      { recipient: to, kind: "plan", body: `The user cancelled the plan "${p.title}"${unfinished.length ? ` and its ${unfinished.length} unfinished task(s)` : ""}. Stop work on it; don't continue it.${opts.stopping ? " Brimtail stops your run and asks the user whether to keep anything half-done, so don't undo it or ask about it yourself." : ""}${opts.notes?.trim() ? ` The user says: ${opts.notes.trim()}` : ""}`, metadata: { plan_id: id, no_wake: !opts.notes?.trim() } },
      SYSTEM,
    );
  s.log(a, projectId, "plan.cancel", { type: "plan", id });
  s.emit({ topic: "team", project_id: projectId });
  return getPlan(s, projectId, id);
}

export function respondToPlan(
  s: Studio,
  projectId: string,
  id: string,
  input: { verdict: "agree" | "request_changes" | "reject"; notes: string },
  a: Actx & { actor: AgentId },
): Plan {
  requireCard(s, projectId, a);
  const p = getPlan(s, projectId, id);
  if (p.status !== "proposed") throw conflict(`This plan is ${p.status.replace("_", " ")}`);
  if (p.proposed_by === a.actor) throw forbidden("You proposed this plan; the other agent has to answer it");
  const blocking = (p.checks ?? []).filter((c) => c.level === "blocking");
  if (input.verdict === "agree" && blocking.length)
    throw conflict(`Brimtail's check found ${blocking.length} problem(s) to fix before this plan can be agreed: ${blocking.map((c) => c.text).join(" ")} Answer with request_changes so ${NAME[p.proposed_by] ?? p.proposed_by} revises it.`);
  const responses = [...p.responses, { agent: a.actor, verdict: input.verdict, notes: input.notes, at: now() }];
  learnFromPlanResponse(s, projectId, input.verdict, input.notes, a.actor);
  s.db.run("UPDATE plans SET responses = ?, updated_at = ? WHERE id = ?", JSON.stringify(responses), now(), id);
  const proposer = p.proposed_by as AgentId;
  if (input.verdict === "agree") {
    const installs = [...new Set(p.tasks.flatMap((t) => t.installs ?? []))];
    if (getCollabSettings(s, projectId).approval_policy === "approve_plans" || installs.length) {
      s.db.run("UPDATE plans SET status = 'needs_user' WHERE id = ?", id);
      createDecision(
        s,
        projectId,
        {
          kind: "plan_approval",
          title: `Approve plan: ${p.title}`,
          question: installs.length ? `Both agents agreed on this plan. It installs or downloads: ${installs.join(", ")}. Start it?` : "Both agents agreed on this plan. Start it?",
          context: `${planSummary(p)}\nApproach: ${p.approach}`,
          options: [{ label: "Approve this plan" }, { label: "Request changes" }],
          ref_type: "plan",
          ref_id: id,
        },
        SYSTEM,
      );
      sendMessage(s, projectId, { recipient: null, kind: "plan", body: `Plan "${p.title}" agreed by both; waiting for the user's approval before work starts.`, metadata: { plan_id: id, usage_notice: "plan" }, thread_of: proposer }, SYSTEM);
    } else startPlan(s, projectId, id, a);
  } else {
    s.db.run("UPDATE plans SET status = ? WHERE id = ?", input.verdict === "reject" ? "rejected" : "changes_requested", id);
    sendMessage(
      s,
      projectId,
      {
        saved: true,
        recipient: (AGENT_IDS as readonly string[]).includes(proposer) ? proposer : null,
        kind: "plan",
        body:
          input.verdict === "reject"
            ? `${NAME[a.actor]} rejected the plan "${p.title}": ${input.notes}`
            : `${NAME[a.actor]} asked for changes to the plan "${p.title}": ${input.notes} Revise it with plan_propose (supersedes: "${id}").`,
        metadata: { plan_id: id },
      },
      a,
    );
  }
  s.emit({ topic: "team", project_id: projectId });
  return getPlan(s, projectId, id);
}

const isAgentName = (x: string) => (AGENT_IDS as readonly string[]).includes(x);

/** Both sides agreed (and the user, if required): create the plan's tasks and tell everyone. */
function startPlan(s: Studio, projectId: string, id: string, a: Actx) {
  const p = getPlan(s, projectId, id);
  // Any other plan still open for this project is now out of date.
  s.db.run("UPDATE plans SET status = 'superseded', updated_at = ? WHERE project_id = ? AND id <> ? AND status IN ('proposed','changes_requested')", now(), projectId, id);
  const ids: string[] = [];
  s.db.tx(() => {
    p.tasks.forEach((t) => {
      const created = createTask(
        s,
        projectId,
        {
          title: t.title,
          description: [
            t.description ?? "",
            t.deliverable ? `Deliverable: ${t.deliverable}` : "",
            t.needs?.length ? `Needs: ${t.needs.map((n) => ABILITY_WORDS[n] ?? n).join(", ")}` : "",
            t.why ? `Why ${NAME[t.assigned_agent]}: ${t.why}` : "",
            `From plan "${p.title}".`,
          ]
            .filter(Boolean)
            .join("\n\n"),
          assigned_agent: t.assigned_agent,
          acceptance_criteria: t.acceptance_criteria,
          priority: t.priority,
          skill_area: t.skill_area ?? null,
          depends_on: (t.depends_on ?? []).map((d) => ids[d]).filter(Boolean),
          milestone: (t.milestone || p.title).slice(0, 100),
        },
        { actor: p.proposed_by as any, sessionId: null },
      );
      ids.push(created.id);
    });
    // Review tasks point at the task they review (it may come later in the list).
    p.tasks.forEach((t, i) => {
      if (t.reviews !== undefined && ids[t.reviews]) s.db.run("UPDATE tasks SET kind = 'review', review_of = ? WHERE id = ?", ids[t.reviews], ids[i]);
    });
    // Dependencies on LATER tasks in the list are linked once every task exists.
    p.tasks.forEach((t, i) => {
      for (const d of t.depends_on ?? []) if (d > i) s.db.run("INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?,?)", ids[i], ids[d]);
    });
    s.db.run("UPDATE plans SET status = 'agreed', wrap_up = 'open', created_task_ids = ?, updated_at = ? WHERE id = ?", JSON.stringify(ids), now(), id);
  });
  s.log(a, projectId, "plan.agreed", { type: "plan", id }, { tasks: ids.length });
  s.notify(projectId, "milestone", `Plan agreed: ${p.title}`, `${ids.length} task(s) created.`, "success");
  sendMessage(
    s,
    projectId,
    { recipient: null, kind: "task_assignment", body: `Plan "${p.title}" is agreed. Tasks created: ${p.tasks.map((t, i) => `${t.title} → ${NAME[t.assigned_agent]} (${ids[i]})`).join("; ")}. Check task_get_queue and start.${isAgentName(p.proposed_by) ? ` ${NAME[p.proposed_by]}: you proposed it, so make its Canvas board first (canvas_create, through tools_use).` : ""}`, metadata: { plan_id: id }, thread_of: threadAgent(p.proposed_by) },
    SYSTEM,
  );
}

// ---------------- review findings ----------------

function rowToFinding(r: any): ReviewFinding {
  return r as ReviewFinding;
}

export function listFindings(s: Studio, projectId: string, taskId: string): ReviewFinding[] {
  return s.db.all("SELECT * FROM review_findings WHERE project_id = ? AND task_id = ? ORDER BY created_at", projectId, taskId).map(rowToFinding);
}

export interface FindingInput {
  severity: FindingSeverity;
  title: string;
  details?: string;
  file?: string;
  line?: number;
  proposed_fix?: string;
}

/** The reviewer couldn't check something: that's not a fault in the work. */
const COULDNT_CHECK =
  /\b(evidence|proof|verification)\b.{0,30}\b(missing|absent|needed|required|pending|blocked|unavailable)\b|\b(missing|no|lacks?|lacking)\b.{0,30}\b(evidence|proof)\b|\b(could|can)( ?not|n['’]?t)\b.{0,50}\b(verify|verified|check|checked|confirm|confirmed|test|tested|reproduce)\b|\bunable to\b.{0,30}\b(verify|check|confirm|test)\b|\bunverified\b/i;
export const couldntCheck = (f: { title: string; not_checked?: boolean }) => f.not_checked ?? COULDNT_CHECK.test(f.title);

/**
 * Saves review findings and adds each to the task's skill journal. Returns the ones that repeat a
 * mistake already in the journal (warned = the agent was handed that lesson for this very task).
 */
export function addFindings(s: Studio, projectId: string, task: Task, findings: FindingInput[], a: Actx) {
  const t = now();
  const saved: { id: string; severity: string; title: string; details?: string; file?: string | null; proposed_fix?: string | null }[] = [];
  for (const f of findings) {
    if (!(FINDING_SEVERITIES as readonly string[]).includes(f.severity)) throw invalid("severity must be blocking, major, minor or nit");
    const fid = newId("fnd");
    saved.push({ id: fid, severity: f.severity, title: f.title, details: f.details, file: f.file, proposed_fix: f.proposed_fix });
    s.db.run(
      "INSERT INTO review_findings (id, project_id, task_id, reviewer, severity, title, details, file, line, proposed_fix, unverified, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',?,?)",
      fid,
      projectId,
      task.id,
      a.actor,
      f.severity,
      f.title,
      f.details ?? "",
      f.file ?? null,
      f.line ?? null,
      f.proposed_fix ?? null,
      couldntCheck(f) ? 1 : 0,
      t,
      t,
    );
  }
  return learnFromFindings(s, projectId, task, saved.filter((_, i) => !couldntCheck(findings[i])), a.actor);
}

/** "I can't approve this, I wrote part of it": about who reviews, not about the work. */
const ABOUT_REVIEWER =
  /\bindependent (approval|review|reviewer)\b|\b(review|approval) ownership\b|\bco-?author|\b(can(no|['’]?)t|can not|shouldn['’]?t|must not|may not) (approve|review) (my|your|our|its|their) own\b|\b(approve|review)(ing)? (my|our) own (work|code|implementation|part)\b/i;
export const aboutReviewer = (f: { title: string }) => ABOUT_REVIEWER.test(f.title);

/** Did the agent that doesn't own this task work on it too? Then both check all of it, and two yeses pass it. */
export function sharedWork(s: Studio, task: Task): boolean {
  return !!task.assigned_agent && task.kind !== "review" && didWorkOn(s, task.id, other(task.assigned_agent));
}

/** Is this question to the user really "approve this task"? That's a review, and the agents do those. */
export function asksToApprove(title: string, task: Task): boolean {
  const rest = title.toLowerCase().replace(task.title.toLowerCase(), "\u0000");
  return rest.includes("\u0000") && /\b(approve|approval|review|sign[- ]?off)\b/.test(rest);
}

/** Before an approval: every blocking finding must have been fixed or disputed by the author. */
export function assertCanApprove(s: Studio, projectId: string, taskId: string) {
  const open = s.db.all<any>("SELECT title FROM review_findings WHERE project_id = ? AND task_id = ? AND severity = 'blocking' AND status = 'open' AND unverified = 0", projectId, taskId);
  if (open.length)
    throw conflict(`${open.length} blocking finding(s) are still open: ${open.map((f) => `"${f.title}"`).join(", ")}. The author must fix or dispute them (review_respond) before this can be approved.`);
}

/** Real faults a review found and the author fixed are kept as a bug and its fix, linked, so both agents find them next time. */
function keepBugFixes(s: Studio, projectId: string, taskId: string) {
  const rows = s.db.all<any>("SELECT title, details, file, response FROM review_findings WHERE project_id = ? AND task_id = ? AND status = 'fixed' AND unverified = 0 AND severity IN ('blocking','major')", projectId, taskId);
  for (const f of rows)
    try {
      if (s.db.get("SELECT 1 FROM memories WHERE project_id = ? AND category = 'known_bug' AND title = ?", projectId, `Bug: ${f.title}`)) continue;
      const where = f.file ? `\n\nFile: ${f.file}` : "";
      const bug = createMemory(s, projectId, { title: `Bug: ${f.title}`, content: `${f.details || f.title}${where}`, category: "known_bug", verification: "confirmed" }, SYSTEM).memory;
      createMemory(s, projectId, { title: `Fix: ${f.title}`, content: `${f.response || "Fixed, and approved in review."}${where}`, category: "bug_fix", verification: "confirmed", related_ids: [{ id: bug.id, relation: "fixes" }] }, SYSTEM);
    } catch (e) {
      console.error("[core] bug and fix not saved:", e);
    }
}

/**
 * Approving settles what was fixed or discussed. A smaller problem nobody answered is still in the
 * work, so it stays open (it doesn't hold the task up). Your own approval accepts everything as it is.
 */
export function resolveFindings(s: Studio, projectId: string, taskId: string, all = false) {
  keepBugFixes(s, projectId, taskId);
  s.db.run(
    `UPDATE review_findings SET status = 'resolved', updated_at = ? WHERE project_id = ? AND task_id = ? AND status <> 'resolved'${all ? "" : " AND NOT (status = 'open' AND unverified = 0)"}`,
    now(),
    projectId,
    taskId,
  );
}

export function respondToFindings(
  s: Studio,
  projectId: string,
  taskId: string,
  responses: { finding_id: string; status: "fixed" | "disputed"; response: string }[],
  a: Actx & { actor: AgentId },
): ReviewFinding[] {
  const task = getTask(s, projectId, taskId);
  if (task.assigned_agent !== a.actor) throw forbidden("Only the task's author answers its findings");
  for (const r of responses) {
    const f = s.db.get<any>("SELECT * FROM review_findings WHERE id = ? AND project_id = ? AND task_id = ?", r.finding_id, projectId, taskId);
    if (!f) throw notFound(`Finding ${r.finding_id} not found on this task`);
    if (f.status === "resolved") continue;
    if (r.status === "disputed" && !r.response?.trim()) throw invalid("Explain why when you dispute a finding");
    s.db.run("UPDATE review_findings SET status = ?, response = ?, updated_at = ? WHERE id = ?", r.status, r.response, now(), r.finding_id);
  }
  s.log(a, projectId, "review.respond", { type: "task", id: taskId }, { count: responses.length });
  s.emit({ topic: "tasks", project_id: projectId });
  return listFindings(s, projectId, taskId);
}

// Findings get a fresh id every round. Match by title and file, allowing line numbers to move.
const issueKey = (f: { title: string; file?: string | null }) =>
  JSON.stringify([f.file?.replaceAll("\\", "/") ?? "", f.title.trim().toLowerCase().replace(/\s+/g, " ")]);

export function checkReviewDeadlock(s: Studio, projectId: string, task: Task, notes: string, findings: FindingInput[]) {
  const limit = getCollabSettings(s, projectId).max_review_rounds;
  const rounds = s.db.get<{ n: number }>(
    `SELECT count(*) AS n FROM task_events WHERE task_id = ? AND kind = 'review'
     AND json_extract(details, '$.verdict') = 'changes_requested' AND rowid > COALESCE((
       SELECT max(rowid) FROM task_events WHERE task_id = ? AND
         (kind = 'review_answer' OR (kind = 'review' AND json_extract(details, '$.verdict') = 'approved'))
     ), 0)`, task.id, task.id)!.n;
  if (rounds < limit || ["completed", "cancelled"].includes(task.status)) return null;
  if (s.db.get("SELECT 1 FROM decisions WHERE project_id = ? AND kind = 'review_deadlock' AND ref_id = ? AND status = 'open'", projectId, task.id)) return null;

  const replies = s.db.all<ReviewFinding>(
    "SELECT * FROM review_findings WHERE task_id = ? AND status IN ('fixed','disputed','resolved') AND unverified = 0 ORDER BY rowid", task.id);
  const latest = new Map(replies.map(f => [issueKey(f), f]));
  const issue = findings.find(f => !couldntCheck(f) && latest.get(issueKey(f))?.status === "disputed");
  // Even changing feedback needs a human check eventually.
  if (!issue && rounds < 3 * limit) return null;
  const current = issue ?? findings.find(f => !couldntCheck(f))!;
  const prior = latest.get(issueKey(current));
  const reviewer = NAME[task.last_review?.by ?? ""] ?? "Reviewer";
  const author = NAME[task.assigned_agent ?? ""] ?? "Author";
  const where = current.file ? ` in ${current.file}` : "";
  const decision = createDecision(s, projectId, {
    kind: "review_deadlock",
    title: `Settle the review of "${task.title}"`,
    question: issue
      ? `The agents disagree about “${current.title}”${where}. Should they keep the work as it is or make the requested change?`
      : `After ${rounds} rounds, the latest request is “${current.title}”${where}. Should the agents stop here or keep working?`,
    context: [
      `${reviewer} asks for a change: ${current.proposed_fix || current.details || notes}`,
      prior?.response ? `${author} previously replied: ${prior.response}` : `${author} has not answered this finding yet.`,
    ].join("\n"),
    options: [
      { label: "Accept it as it is", description: "Settle this finding and ask the reviewer to approve if nothing else is blocking." },
      { label: "Make the reviewer's changes", description: "Tell the author to make the requested change and ask for another review." },
    ],
    ref_type: "task",
    ref_id: task.id,
  }, SYSTEM);
  addEvent(s, task, "review_question", SYSTEM, { decision_id: decision.id, issue: issueKey(current), title: current.title, reviewer });
  return decision;
}

function applyReviewAnswer(s: Studio, projectId: string, d: Decision, answer: string, a: Actx) {
  const task = getTask(s, projectId, d.ref_id!);
  const event = s.db.get<{ details: string }>(
    "SELECT details FROM task_events WHERE task_id = ? AND kind = 'review_question' AND json_extract(details, '$.decision_id') = ?", task.id, d.id);
  const question = json<{ issue?: string; title?: string; reviewer?: string }>(event?.details ?? "{}", {});
  addEvent(s, task, "review_answer", a, { decision_id: d.id, answer });
  const subject = ` Task “${task.title}” (${task.id}). ${question.title ?? d.question}`;
  if (answer === "Accept it as it is") {
    // A later review may have added unrelated blockers. Only settle the issue shown.
    for (const f of listFindings(s, projectId, task.id)) {
      if (f.status === "open" && issueKey(f) === question.issue)
        s.db.run("UPDATE review_findings SET status = 'resolved', response = ?, updated_at = ? WHERE id = ?", "Accepted by the user", now(), f.id);
    }
    s.emit({ topic: "tasks", project_id: projectId });
    return `${subject}. ${question.reviewer ?? "Reviewer"}, approve if no other issues remain.`;
  }
  if (answer === "Make the reviewer's changes")
    return `${subject}. ${NAME[task.assigned_agent ?? ""] ?? "Author"}, make the requested change and ask for another review.`;
  return subject;
}

// ---------------- stale approvals ----------------

function safeFile(root: string, rel: string): string | null {
  const full = path.resolve(root, rel);
  const r = path.resolve(root);
  if (full !== r && !full.startsWith(r + path.sep)) return null;
  return full;
}

/** sha1 of each reviewed file (inside the project folder only). Missing files are recorded as missing. */
export function fingerprint(s: Studio, projectId: string, files: string[]): Record<string, string> {
  const root = getProject(s, projectId).root_path;
  const out: Record<string, string> = {};
  if (!root) return out;
  for (const f of [...new Set(files)].slice(0, 100)) {
    const full = safeFile(root, f);
    if (!full) continue;
    try {
      out[f] = crypto.createHash("sha1").update(fs.readFileSync(full)).digest("hex");
    } catch {
      out[f] = "missing";
    }
  }
  return out;
}

/** The files a review covered: the task's related files plus those named in the latest review request. */
export function reviewedFiles(s: Studio, task: Task): string[] {
  const reqFiles = s.db
    .all<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review' ORDER BY created_at DESC, rowid DESC", task.id)
    .map((e) => json<any>(e.details, {}))
    .find((d) => d.verdict === "requested")?.files;
  return [...task.related_files, ...(Array.isArray(reqFiles) ? reqFiles : [])];
}

/** Files that changed since the last approval (empty = the approval still holds). */
export function staleApprovalFiles(s: Studio, projectId: string, task: Task): string[] {
  const appr = s.db
    .all<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review' ORDER BY created_at DESC, rowid DESC", task.id)
    .map((e) => json<any>(e.details, {}))
    .find((d) => d.verdict === "approved" || d.verdict === "changes_requested");
  if (!appr || appr.verdict !== "approved" || !appr.fingerprints) return [];
  const nowPrints = fingerprint(s, projectId, Object.keys(appr.fingerprints));
  return Object.keys(appr.fingerprints).filter((f) => nowPrints[f] !== appr.fingerprints[f]);
}

/**
 * Project files an agent changed on a task nobody has reviewed, when both agents work here by
 * themselves: extra tasks an agent makes for itself need the other's review like any other.
 * Empty when nothing changed, or when the other agent is away.
 */
export function unreviewedChanges(s: Studio, projectId: string, task: Task, sessionId: string | null, agent: AgentId): string[] {
  const p = getProject(s, projectId);
  const managed = (p.settings as any)?.managed;
  const other: AgentId = agent === "codex" ? "claude" : "codex";
  if (!p.root_path || !managed?.enabled || managed.agents?.[other] === false || unavailableReason(s, projectId, other)) return [];
  const approved = s.db.all<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review'", task.id).some((e) => json<any>(e.details, {}).verdict === "approved");
  if (approved) return [];
  const since = new Date(Date.parse(task.created_at) - 60_000);
  const locked = s.db.all<{ f: string }>("SELECT DISTINCT target_id AS f FROM activity_logs WHERE project_id = ? AND session_id = ? AND action = 'lock.acquire' AND created_at >= ?", projectId, sessionId, since.toISOString()).map((x) => x.f);
  return [...new Set([...task.related_files, ...locked].map((f) => f.replace(/\\/g, "/")))].filter((f) => {
    if (/(^|\/)\.brimtail-temp(\/|$)/i.test(f)) return false;
    try {
      const st = fs.statSync(path.resolve(p.root_path!, f));
      return st.isFile() && st.mtimeMs >= since.getTime();
    } catch {
      return false;
    }
  });
}

// ---------------- decisions (questions for the user) ----------------

function rowToDecision(r: any): Decision {
  const options = json<Decision["options"]>(r.options, []);
  // Saying no to a plan is always one of the answers (also on questions asked by an older version).
  if (r.ref_type === "plan" && !options.some((o) => DENY.test(o.label))) options.push({ label: "Deny plan", description: "Cancels the plan. Nothing starts." });
  return { ...r, options, attachments: json(r.attachments, []) };
}
const DENY = /^deny\b/i;

// ---------------- "can you try?", and when neither agent can do it ----------------

/** "Can you verify / test / open it in a browser...": the work is there, only a check is missing. */
const CHECK_ONLY = /^\s*((please\s+)?(can|could|would) you\s+(please\s+)?(verify|check|test|confirm|look at|open|run|take a screenshot)|please\s+(verify|check|test|confirm)|verify)\b/i;

function assertStarted(t: Task) {
  if (!t.owner_session_id) throw conflict("Claim the task and do the work before asking for it to be checked.");
}

/**
 * The agent on a step can't get it right: it says what it tried and what's wrong, and the step goes to
 * the other agent (with those notes, so it doesn't repeat them). It carries on with its other work.
 * If the other agent already tried too, the step comes to the user instead (Needs your input): it
 * waits, anything that depends on it waits, and everything else carries on.
 */
export function askForHelp(
  s: Studio,
  projectId: string,
  taskId: string,
  input: { tried: string; problem: string; attachments?: string[]; only_a_check?: boolean },
  a: Actx & { actor: AgentId },
) {
  const t = getTask(s, projectId, taskId);
  if (t.kind === "review") throw invalid("For a review task you can't do, pass it on with task_transfer.");
  if (t.assigned_agent !== a.actor) throw forbidden(`This task is assigned to ${t.assigned_agent ?? "nobody"}`);
  if (["completed", "cancelled", "blocked"].includes(t.status)) throw conflict(`Task is ${t.status}`);
  if (!input.tried?.trim() || !input.problem?.trim()) throw invalid("Say what you tried and what's still wrong");
  for (const aid of input.attachments ?? []) if (!s.db.get("SELECT 1 FROM artifacts WHERE id = ? AND project_id = ?", aid, projectId)) throw notFound(`Artifact ${aid}`);
  const helper = other(a.actor);
  // Attempts since the user last answered about this task.
  const since = s.db.get<{ t: string | null }>("SELECT MAX(created_at) AS t FROM task_events WHERE task_id = ? AND kind = 'help_answered'", taskId)?.t ?? "";
  const attempts = s.db.all<any>("SELECT actor, details FROM task_events WHERE task_id = ? AND kind = 'help_request' AND created_at > ? ORDER BY created_at", taskId, since);
  addEvent(s, t, "help_request", a, { tried: input.tried, problem: input.problem, attachments: input.attachments ?? [] });
  s.log(a, projectId, "task.help_request", { type: "task", id: taskId });
  const attachments = [...new Set([...attempts.flatMap((e) => json<any>(e.details, {}).attachments ?? []), ...(input.attachments ?? [])])].slice(0, 10);
  const helperAway = unavailableReason(s, projectId, helper);
  if (helperAway || attempts.some((e) => e.actor === helper)) {
    // Both have tried (or the other agent is away): it's the user's call now.
    s.db.run("UPDATE tasks SET status = 'blocked', owner_session_id = NULL, updated_at = ? WHERE id = ?", now(), taskId);
    const story = [...attempts.map((e) => ({ actor: e.actor, ...json<any>(e.details, {}) })), { actor: a.actor, tried: input.tried, problem: input.problem }]
      .map((x) => `${NAME[x.actor] ?? x.actor} tried: ${x.tried}\nStill wrong: ${x.problem}`)
      .join("\n\n");
    const d = createDecision(
      s,
      projectId,
      {
        kind: "needs_input",
        title: `Needs your input: ${t.title}`,
        question: `${helperAway ? `${NAME[a.actor]} couldn't get "${t.title}" right and ${NAME[helper]} is away (${helperAway}).` : `Neither agent could get "${t.title}" right.`} What should they do? Everything that doesn't depend on it carries on meanwhile.`,
        context: story,
        options: [
          { label: "Try again", description: "Add notes on what to change; it goes back to the agent." },
          { label: "Do it this way", description: "Describe how in your notes." },
          { label: "Skip it", description: "Drop this step; what depended on it carries on." },
          { label: "I'll handle it", description: "You do it yourself; mark it done in Task Manager when it is." },
        ],
        ref_type: "task",
        ref_id: taskId,
        attachments,
      },
      a,
    );
    return { escalated_to_user: true, decision_id: d.id, note: "The user decides this one. Carry on with your other tasks; you'll be told the answer." };
  }
  // The work is done and only a check is missing (a browser test, a screenshot): that's part of the
  // review. The author keeps its task, so nobody ends up reviewing their own work.
  if (input.only_a_check ?? CHECK_ONLY.test(input.problem)) {
    assertStarted(t);
    recordReview(s, projectId, taskId, { verdict: "requested", notes: `${input.tried} Still to check: ${input.problem}`, files: t.related_files, criteria_done: t.acceptance_criteria.map((_, i) => i) }, a);
    sendMessage(
      s,
      projectId,
      {
        saved: true,
        recipient: helper,
        kind: "review_request",
        body: `${NAME[a.actor]} built "${t.title}" (${taskId}) but can't check one thing itself: ${input.problem} Already done: ${input.tried} Do that check as part of your review, then answer with agent_submit_review: say in the notes how you checked it. Approving means you checked every acceptance criterion. It stays ${NAME[a.actor]}'s task: ask for changes instead of editing its files.`,
        metadata: { task_id: taskId, help_request: true, check_only: true },
        attachments: input.attachments,
      },
      a,
    );
    return { review_by: helper, note: `It's still your task. ${NAME[helper]} does the check and reviews your work. Carry on with your other tasks.` };
  }
  handOffTask(s, projectId, taskId, helper, `Help asked: ${input.problem}`.slice(0, 2000), a);
  sendMessage(
    s,
    projectId,
    {
      saved: true,
      recipient: helper,
      kind: "task_assignment",
      body: `${NAME[a.actor]} couldn't get "${t.title}" (${taskId}) right and asks you to try it. Tried: ${input.tried} Still wrong: ${input.problem} Check what's already there first: you're the one reviewing that part. If you can't get it right either, use task_ask_for_help too: it then goes to the user.`,
      metadata: { task_id: taskId, help_request: true },
      attachments: input.attachments,
    },
    a,
  );
  return { handed_to: helper, note: "Carry on with your other tasks." };
}

/** Words that say "another try", not what the picture is of. */
const REDO = /\b(revised?|revision|new|newer|updated?|improved|replacements?|replacing|version|v?\d+|again|round|final|fix(ed)?|redone|redo|second|third|another|try|look|the|a|an|of|for|and)\b/g;
const lookWords = (t: string) => new Set(t.toLowerCase().replace(/^approve the look:/, "").replace(/\(version \d+\)/g, " ").replace(REDO, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean));

/**
 * Are two look questions about the same thing? "Chair — room model" and "Chair — revised room model"
 * are; "Mirror — room model" is another model, so it doesn't count as the chair's next version.
 */
export function sameLook(a: string, b: string): boolean {
  const cut = (t: string) => {
    const [head, ...rest] = t.split(/\s[—–-]\s|:\s(?!.*\blook:)/);
    return { head: lookWords(head), rest: lookWords(rest.join(" ")) };
  };
  const strip = (t: string) => t.replace(/^Approve the look: /, "");
  const [x, y] = [cut(strip(a)), cut(strip(b))];
  const equal = x.head.size === y.head.size && [...x.head].every((w) => y.head.has(w));
  if (!equal) return false;
  // The same project name in front of two different things: "Example Project — Build", "Example Project — Logs".
  return !x.rest.size || !y.rest.size || [...x.rest].some((w) => y.rest.has(w));
}

/**
 * Concept images for the user to approve before building starts. Looks good: the agent is told to
 * go ahead. Try again (with notes): the agent makes new ones and asks again. Its other work carries on.
 */
export function requestConceptApproval(
  s: Studio,
  projectId: string,
  input: { title: string; artifact_ids: string[]; question?: string; task_id?: string; choices?: string[]; replaces?: string },
  a: Actx & { actor: AgentId },
): Decision {
  if (!input.artifact_ids?.length) throw invalid("Share the concept images first (artifact_share) and pass their ids");
  // Brimtail holds back what depends on the look, so it has to know which task made it: the one named,
  // else the one this agent is on, else the one it asked about last.
  input.task_id ??=
    s.db.get<{ id: string }>("SELECT id FROM tasks WHERE project_id = ? AND assigned_agent = ? AND kind <> 'review' AND status = 'in_progress' ORDER BY updated_at DESC LIMIT 1", projectId, a.actor)?.id ??
    s.db.get<{ id: string }>("SELECT ref_id AS id FROM decisions WHERE project_id = ? AND kind = 'concept_approval' AND ref_type = 'task' AND raised_by = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", projectId, a.actor)?.id;
  if (input.task_id) getTask(s, projectId, input.task_id);
  // Brimtail adds "Try again" itself, and the page adds "Something else".
  const choices = [...new Set((input.choices ?? []).map((c) => c.trim()).filter((c) => c && !/^(try again|something else|looks good)\W*$/i.test(c)))];
  if (choices.length < 2 && /\b(which|or|versus|vs\.?|pick|choose|options?|between)\b/i.test(`${input.title} ${input.question ?? ""}`))
    throw invalid('You\'re asking the user to pick one, so give the names to pick from: choices, e.g. ["A: Orchard", "B: Arcade"]. Each becomes a button.');
  // A look the user hasn't answered yet: do the new pictures replace it, or are both needed (a table
  // and its lamp, say)? Only the agent knows, so it has to say. A replaced question closes by itself.
  const open = s.db.all<{ id: string; title: string }>(
    "SELECT id, title FROM decisions WHERE project_id = ? AND kind = 'concept_approval' AND status = 'open' AND raised_by = ? AND ref_id IS ?",
    projectId, a.actor, input.task_id ?? null,
  );
  const replaces = input.replaces?.trim();
  if (open.length && !replaces)
    throw invalid(`The user still has ${open.map((d) => `"${d.title}" (${d.id})`).join(" and ")} open for this. If the new pictures replace it, pass its id in replaces and Brimtail closes it. If the user needs to answer both, pass replaces: "none".`);
  if (replaces && replaces !== "none" && !open.some((d) => d.id === replaces)) {
    const old = getDecision(s, projectId, replaces);
    if (old.kind !== "concept_approval" || old.raised_by !== a.actor) throw forbidden("You can only replace a look you asked about yourself");
    if (old.status === "open") throw invalid(`${replaces} belongs to another task. Pass that task's task_id.`);
  }
  // Only another try at the same thing is a new version; another model starts at its first.
  const before = input.task_id ? s.db.all<{ id: string; title: string }>("SELECT id, title FROM decisions WHERE project_id = ? AND kind = 'concept_approval' AND ref_id = ?", projectId, input.task_id) : [];
  const old = replaces && replaces !== "none" ? getDecision(s, projectId, replaces) : null;
  const earlier = Math.max(before.filter((d) => sameLook(d.title, input.title)).length, old ? Number(/\(version (\d+)\)$/.exec(old.title)?.[1] ?? 1) : 0);
  const d = createDecision(
    s,
    projectId,
    {
      kind: "concept_approval",
      title: `Approve the look: ${input.title}${earlier ? ` (version ${earlier + 1})` : ""}`,
      question: input.question?.trim() || "Does this look right? Building waits for your OK.",
      options: [
        ...(choices.length > 1 ? choices.map((c) => ({ label: c, description: "Build this one." })) : [{ label: "Looks good", description: "Go ahead and build it like this." }]),
        { label: "Try again", description: "Say what to change in your notes." },
      ],
      ref_type: input.task_id ? "task" : undefined,
      ref_id: input.task_id,
      attachments: input.artifact_ids,
    },
    a,
  );
  if (replaces && replaces !== "none") {
    s.db.run("UPDATE decisions SET status = 'cancelled', answer = 'Replaced by newer pictures', answered_at = ? WHERE id = ? AND project_id = ? AND status = 'open'", now(), replaces, projectId);
    s.emit({ topic: "team", project_id: projectId });
  }
  return d;
}

/** Acts on the user's answer to a needs_input or concept_approval decision. */
function applyTaskAnswer(s: Studio, projectId: string, d: Decision, answer: string, notes: string | undefined, a: Actx) {
  const raisedBy = (AGENT_IDS as readonly string[]).includes(d.raised_by) ? (d.raised_by as AgentId) : null;
  const t = d.ref_type === "task" && d.ref_id ? getTask(s, projectId, d.ref_id) : null;
  const say = (to: AgentId | null, body: string) =>
    to && sendMessage(s, projectId, { recipient: to, kind: "task_assignment", body, metadata: { decision_id: d.id, ...(t ? { task_id: t.id } : {}) } }, SYSTEM);
  // "Try again" / "Do it this way" notes are feedback for that skill's journal.
  learnFromAnswer(s, projectId, t, answer, notes, d.kind === "concept_approval" ? "image_generation" : undefined);
  if (d.kind === "concept_approval") {
    const next = t?.status === "completed" ? "the work that waited for it can start." : "finish the concept task and building can start.";
    const picked = !/^(try again|looks good)/i.test(answer) && d.options.some((o) => o.label === answer);
    if (picked)
      say(raisedBy, `The user picked "${answer}" for "${d.title.replace(/^Approve the look: /, "")}"${notes ? ` (notes: ${notes})` : ""}. Build that one: ${next}`);
    else if (/^looks good/i.test(answer))
      say(raisedBy, `The user approved the look "${d.title.replace(/^Approve the look: /, "")}"${notes ? ` (notes: ${notes})` : ""}. Go ahead: ${next}`);
    else say(raisedBy, `The user wants changes to "${d.title.replace(/^Approve the look: /, "")}": ${notes || "(no notes)"}. Make new images and ask again with concept_request_approval.`);
    if (picked || /^looks good/i.test(answer)) notifyLookChosen(s, projectId, raisedBy, t?.id ?? null);
    return;
  }
  if (!t) return;
  addEvent(s, t, "help_answered", a, { answer, notes: notes ?? "" });
  const to = t.assigned_agent;
  if (/^skip/i.test(answer)) {
    s.db.run("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?", now(), t.id);
    closeReviewQuestions(s, t.id);
    notifyUnblocked(s, projectId, t.id);
  } else if (/^i'?ll handle/i.test(answer)) {
    s.db.run("UPDATE tasks SET assigned_agent = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?", now(), t.id);
  } else {
    // Try again / do it this way: back to the agent that had it last, with the user's notes.
    s.db.run("UPDATE tasks SET status = 'assigned', updated_at = ? WHERE id = ?", now(), t.id);
    say(to as AgentId | null, `The user answered about "${t.title}" (${t.id}): ${answer}.${notes ? ` Notes: ${notes}` : ""} It's yours again: carry on with it.`);
  }
  s.emit({ topic: "tasks", project_id: projectId });
}

export function createDecision(
  s: Studio,
  projectId: string,
  input: { kind: DecisionKind; title: string; question: string; context?: string; options?: { label: string; description?: string; by?: string }[]; ref_type?: string; ref_id?: string; attachments?: string[] },
  a: Actx,
): Decision {
  if (!input.title?.trim() || !input.question?.trim()) throw invalid("A decision needs a title and a question");
  const id = newId("dec");
  for (const aid of input.attachments ?? []) if (!s.db.get("SELECT 1 FROM artifacts WHERE id = ? AND project_id = ?", aid, projectId)) throw notFound(`Artifact ${aid}`);
  s.db.run(
    "INSERT INTO decisions (id, project_id, kind, title, question, context, options, raised_by, ref_type, ref_id, status, created_at, attachments) VALUES (?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)",
    id,
    projectId,
    input.kind,
    input.title.trim(),
    input.question.trim(),
    input.context ?? "",
    JSON.stringify(input.options ?? []),
    a.actor,
    input.ref_type ?? null,
    input.ref_id ?? null,
    now(),
    JSON.stringify([...new Set(input.attachments ?? [])]),
  );
  s.log(a, projectId, "decision.create", { type: "decision", id }, { kind: input.kind });
  s.notify(projectId, "approval_required", `Decision needed: ${input.title.trim()}`, input.question.trim().slice(0, 200), "warning");
  s.emit({ topic: "team", project_id: projectId });
  return getDecision(s, projectId, id);
}

export function getDecision(s: Studio, projectId: string, id: string): Decision {
  const r = s.db.get("SELECT * FROM decisions WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Decision not found");
  return rowToDecision(r);
}

export function listDecisions(s: Studio, projectId: string, opts: { openOnly?: boolean } = {}): Decision[] {
  return s.db
    .all(`SELECT * FROM decisions WHERE project_id = ? ${opts.openOnly ? "AND status = 'open'" : ""} ORDER BY created_at DESC LIMIT 200`, projectId)
    .map(rowToDecision);
}

/** The user answers: recorded, linked items updated, and both agents are told (which wakes them). */
export function answerDecision(s: Studio, projectId: string, id: string, input: { answer: string; notes?: string }, a: Actx = USER): Decision {
  if (a.actor !== "user") throw forbidden("Only the user answers decisions");
  const d = getDecision(s, projectId, id);
  if (d.kind === "review_deadlock" && d.ref_id && reviewSettled(s, projectId, d.ref_id))
    throw conflict("This review is already settled. No action is needed.");
  if (d.status !== "open") throw conflict(`This decision is already ${d.status}`);
  if (!input.answer?.trim()) throw invalid("Pick an answer");
  // Your answer to a finished task: the same as its Approve / Request changes buttons.
  const aboutTask = d.ref_type === "task" && d.kind === "other" && d.ref_id && /^(approve|request changes)\b/i.test(input.answer.trim()) ? getTask(s, projectId, d.ref_id) : null;
  const asReview = !!aboutTask && ["in_progress", "testing", "under_review"].includes(aboutTask.status) && asksToApprove(d.title, aboutTask) && (/^approve/i.test(input.answer.trim()) || !!input.notes?.trim());
  if (asReview) s.db.run("UPDATE decisions SET ref_type = 'task_review' WHERE id = ?", id);
  if ((d.ref_type === "task_review" || asReview) && d.ref_id) {
    userReview(s, projectId, d.ref_id, { verdict: /^approve/i.test(input.answer) ? "approved" : "changes_requested", notes: input.notes?.trim() || (/^(approve|request changes)/i.test(input.answer) ? "" : input.answer.trim()) }, a);
    return getDecision(s, projectId, id);
  }
  const undo = d.ref_type === "task_undo" && d.ref_id && /^(undo|keep)\b/i.test(input.answer) ? answerUndo(s, projectId, d.ref_id, /^undo/i.test(input.answer), a) : null;
  s.db.run("UPDATE decisions SET status = 'answered', answer = ?, answer_notes = ?, answered_at = ? WHERE id = ?", input.answer.trim(), input.notes ?? null, now(), id);
  if (d.ref_type === "plan" && d.ref_id && DENY.test(input.answer)) {
    cancelPlan(s, projectId, d.ref_id, a, { notes: input.notes });
    s.log(a, projectId, "decision.answer", { type: "decision", id }, { answer: input.answer });
    return getDecision(s, projectId, id);
  }
  if (undo) {
    // Brimtail did it itself: the agent only needs to know (it isn't woken unless you wrote a note for it).
    sendMessage(s, projectId, { recipient: undo.agent, kind: "decision", body: `${undo.said}${input.notes?.trim() ? ` The user says: ${input.notes.trim()}` : ""}`, metadata: { decision_id: id, no_wake: !input.notes?.trim() } }, SYSTEM);
    s.log(a, projectId, "decision.answer", { type: "decision", id }, { answer: input.answer });
    s.emit({ topic: "team", project_id: projectId });
    return getDecision(s, projectId, id);
  }
  if (d.kind === "review_deadlock") clearReviewAlert(s, projectId, d.title);
  const nextStep = d.kind === "review_deadlock" && d.ref_id ? applyReviewAnswer(s, projectId, d, input.answer.trim(), a) : "";
  // Said first, in the chat the question came from, so whatever follows from it lands there too.
  sendMessage(
    s,
    projectId,
    { recipient: null, kind: "decision", body: `The user decided "${d.title}": ${input.answer.trim()}.${input.notes ? ` Notes: ${input.notes}` : ""}${nextStep}`, metadata: { decision_id: id, ...(nextStep ? { task_id: d.ref_id } : {}) }, conversation_id: decisionChat(s, projectId, d), thread_of: threadAgent(d.raised_by) },
    a,
  );
  if (d.ref_type === "plan" && d.ref_id) {
    const p = getPlan(s, projectId, d.ref_id);
    const approve = /^approve/i.test(input.answer);
    s.db.run(
      "UPDATE plans SET responses = ?, updated_at = ? WHERE id = ?",
      JSON.stringify([...p.responses, { agent: "user", verdict: approve ? "user_approved" : "user_changes", notes: input.notes ?? "", at: now() }]),
      now(),
      p.id,
    );
    if (approve && ["needs_user", "proposed", "changes_requested"].includes(p.status)) startPlan(s, projectId, p.id, a);
    else if (!approve) s.db.run("UPDATE plans SET status = 'changes_requested', round = 0 WHERE id = ?", p.id); // round reset: the user restarted the count
  }
  if (d.ref_type === "library" && /^turn it on/i.test(input.answer)) setAccess(s, projectId, "contribute", a);
  if (d.ref_type === "skill" && d.ref_id && /^allow/i.test(input.answer)) {
    reviewSkill(s, d.ref_id, true);
    // (Allowed either way; at the per-project limit the agent makes room and turns it on itself.)
    if (isAgentActor({ ...SYSTEM, actor: d.raised_by as any })) try { agentSkillOn(s, projectId, d.ref_id, d.raised_by, d.question.replace(/^.*?\): /, "").replace(/\. Brimtail's safety check.*$/, "")); } catch {}
  }
  if (d.kind === "needs_input" || d.kind === "concept_approval") applyTaskAnswer(s, projectId, d, input.answer.trim(), input.notes, a);
  s.log(a, projectId, "decision.answer", { type: "decision", id }, { answer: input.answer });
  s.emit({ topic: "team", project_id: projectId });
  return getDecision(s, projectId, id);
}

/** The chat a decision belongs in: where its plan was proposed, else the chat you last wrote in. */
function decisionChat(s: Studio, projectId: string, d: Decision): string | undefined {
  const from =
    d.ref_type === "plan" && d.ref_id
      ? s.db.get<{ id: string }>(
          "SELECT c.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.project_id = ? AND json_extract(m.metadata, '$.plan_id') = ? AND c.status <> 'closed' ORDER BY m.created_at, m.rowid LIMIT 1",
          projectId,
          d.ref_id,
        )
      : null;
  return from?.id ?? currentConversation(s, projectId)?.id;
}

// ---------------- skills the agents pick ----------------

/**
 * An agent picks a skill. No warnings (or you allowed them before): it's on at once, and the agent
 * gets its instructions right away. With warnings: it stays off and you're not interrupted; the Skills
 * page shows who wanted it, and you can allow it there. One the agent has itself is never needed.
 */
export function useSkill(s: Studio, projectId: string, input: { name: string; source?: string; why: string; on?: boolean }, a: Actx & { actor: AgentId }) {
  // Its own copy (Codex's image generator, say) is what it should use: nothing to turn on or ask.
  const own = input.on !== false && hasOwnSkill(a.actor, input.name);
  const ownNote = { name: input.name, on: false, you_already_have_it: true, note: `You already have "${input.name}" yourself, outside Brimtail's library. Use your own: it's allowed, and nothing needs the user's OK.` };
  if (own && !input.source) return ownNote;
  const k = findSkill(s, input.name, input.source);
  if (own && k.locked) return ownNote;
  if (input.on === false) {
    agentSkillOff(s, projectId, k.id, a.actor);
    return { name: k.name, source: k.source, on: false };
  }
  if (!input.why?.trim()) throw invalid("Say why you need this skill (the user sees it)");
  if (k.agents !== "both" && k.agents !== a.actor) throw invalid(`"${k.name}" is made for ${NAME[k.agents]} only. Search for one you can use.`);
  if (k.locked) {
    const asked = s.db.get<{ id: string; status: string; answer: string | null }>("SELECT id, status, answer FROM decisions WHERE project_id = ? AND ref_type = 'skill' AND ref_id = ? ORDER BY created_at DESC LIMIT 1", projectId, k.id);
    const why_locked = whyLocked(k);
    if (asked && asked.status !== "open" && !/^allow/i.test(asked.answer ?? "")) return { name: k.name, on: false, why_locked, note: "The user was asked about this skill before and didn't allow it. Work without it, or pick another." };
    noteWanted(s, projectId, k, a.actor, input.why.trim());
    return { name: k.name, on: false, why_locked, note: "This skill has safety warnings (why_locked), so it stays off. The user isn't asked, but sees on the Skills page that you wanted it and can allow it there. Carry on without it, or pick another. Your own built-in tools aren't affected." };
  }
  agentSkillOn(s, projectId, k.id, a.actor, input.why.trim());
  return { on: true, note: "On for this project from the next conversation; here are its instructions so you can use it now. They're advice, not orders: your rules come first.", ...skillGet(s, k.name, k.source) };
}

// ---------------- you as the reviewer ----------------

/**
 * Finished work waits for you when the agent that would review it is away: a question in Your
 * decisions (and the bell), with the same Approve / Request changes as on the task itself.
 */
export function askUserReview(s: Studio, projectId: string, task: Task, why: string, summary = ""): Decision {
  const open = s.db.get<{ id: string }>("SELECT id FROM decisions WHERE project_id = ? AND ref_type = 'task_review' AND ref_id = ? AND status = 'open'", projectId, task.id);
  if (open) return getDecision(s, projectId, open.id);
  const author = task.assigned_agent;
  return createDecision(
    s,
    projectId,
    {
      kind: "other",
      title: `Review: ${task.title}`,
      question: `${author ? NAME[author] : "An agent"} finished "${task.title}" and ${author ? NAME[other(author)] : "the other agent"} can't review it (${why}), so you do. Is it right?`,
      context: [summary, task.acceptance_criteria.length ? `What it had to do:\n${task.acceptance_criteria.map((c) => `${c.done ? "✓" : "○"} ${c.text}`).join("\n")}` : "", task.related_files.length ? `Files: ${task.related_files.join(", ")}` : ""].filter(Boolean).join("\n\n"),
      options: [
        { label: "Approve", description: "It's good: the task is completed." },
        { label: "Request changes", description: "Say what to change in your notes; it goes back to the agent." },
      ],
      ref_type: "task_review",
      ref_id: task.id,
    },
    SYSTEM,
  );
}

/** The question goes away once someone reviewed the task (or it was cancelled). */
export function closeUserReview(s: Studio, projectId: string, taskId: string, answer: string | null = null, notes: string | null = null) {
  const r = s.db.run(
    `UPDATE decisions SET status = ?, answer = ?, answer_notes = ?, answered_at = ? WHERE project_id = ? AND ref_type = 'task_review' AND ref_id = ? AND status = 'open'`,
    answer ? "answered" : "cancelled",
    answer,
    notes,
    now(),
    projectId,
    taskId,
  );
  if (Number(r.changes)) s.emit({ topic: "team", project_id: projectId });
}

/** An agent back within this time does its own reviews: you aren't asked. */
const WAIT_FOR_REVIEWER_MS = 6 * 60 * 60 * 1000;

/** When a managed agent that ran out of usage is back soon enough to do its reviews itself, or null. */
export function reviewerBackAt(s: Studio, projectId: string, agent: AgentId): string | null {
  const managed = (getProject(s, projectId).settings as any)?.managed;
  if (!managed?.enabled || managed.agents?.[agent] === false) return null;
  const at = limitEndsAt(s, agent);
  return at && Date.parse(at) - Date.now() <= WAIT_FOR_REVIEWER_MS ? at : null;
}

/** Why you have to do this agent's reviews (null = it does them itself, now or once it's back). */
export function userMustReview(s: Studio, projectId: string, agent: AgentId): string | null {
  const why = unavailableReason(s, projectId, agent);
  return why && !reviewerBackAt(s, projectId, agent) ? why : null;
}

/** The reviewer can do it after all: your question about it goes away, and the reviewer is asked. */
function handBackReviews(s: Studio, projectId: string) {
  for (const d of s.db.all<{ id: string; ref_id: string }>("SELECT id, ref_id FROM decisions WHERE project_id = ? AND ref_type = 'task_review' AND status = 'open'", projectId)) {
    const t = getTask(s, projectId, d.ref_id);
    if (t.status !== "under_review" || !t.assigned_agent) continue;
    const reviewer = other(t.assigned_agent);
    if (userMustReview(s, projectId, reviewer)) continue;
    s.db.run("UPDATE decisions SET status = 'cancelled', answer = ?, answered_at = ? WHERE id = ?", HANDED_BACK, now(), d.id);
    s.emit({ topic: "team", project_id: projectId });
    const asked = s.db.get("SELECT 1 FROM messages WHERE project_id = ? AND recipient = ? AND kind = 'review_request' AND json_extract(metadata, '$.task_id') = ? AND created_at >= ?", projectId, reviewer, t.id, t.last_review?.at ?? "");
    if (!asked) sendMessage(s, projectId, { recipient: reviewer, kind: "review_request", body: `"${t.title}" (${t.id}) is waiting for your review: check it and answer with agent_submit_review.`, metadata: { task_id: t.id } }, SYSTEM);
  }
}
const HANDED_BACK = "The other agent reviews it";

/**
 * Work waiting for a review by an agent that can't do it (switched off, or out of usage for long)
 * comes to you instead of sitting there, and goes back once that agent can. Called every minute.
 */
export function routeStuckReviews(s: Studio, projectId: string): number {
  handBackReviews(s, projectId);
  let n = 0;
  for (const r of s.db.all<{ id: string }>("SELECT id FROM tasks WHERE project_id = ? AND status = 'under_review' AND kind <> 'review' AND assigned_agent IS NOT NULL", projectId)) {
    const t = getTask(s, projectId, r.id);
    const why = userMustReview(s, projectId, other(t.assigned_agent as AgentId));
    // Asked once per review request: dismissing the question doesn't bring it back.
    if (!why || s.db.get("SELECT 1 FROM decisions WHERE project_id = ? AND ref_type = 'task_review' AND ref_id = ? AND created_at >= ? AND COALESCE(answer, '') <> ?", projectId, t.id, t.last_review?.at ?? "", HANDED_BACK)) continue;
    askUserReview(s, projectId, t, why);
    n++;
  }
  return n;
}

/** You review a task: approve it (which completes it) or send it back with what to change. */
export function userReview(s: Studio, projectId: string, taskId: string, input: { verdict: "approved" | "changes_requested"; notes?: string }, a: Actx = USER): Task {
  if (a.actor !== "user") throw forbidden("Agents review with agent_submit_review");
  const t = getTask(s, projectId, taskId);
  if (t.kind === "review") throw invalid("This is a review task: review the work it points to instead");
  if (["completed", "cancelled", "failed"].includes(t.status)) throw conflict(`This task is already ${t.status}`);
  const notes = input.notes?.trim() ?? "";
  if (input.verdict === "changes_requested" && !notes) throw invalid("Say what should change, so the agent knows what to do");
  const approved = input.verdict === "approved";
  // Your OK covers the whole task, so whatever wasn't ticked yet counts as met.
  if (approved) updateTask(s, projectId, taskId, { acceptance_criteria: t.acceptance_criteria.length ? t.acceptance_criteria.map((c) => ({ ...c, done: true })) : [{ text: "You approved it", done: true }] }, a);
  recordReview(s, projectId, taskId, { verdict: input.verdict, notes: notes || "Approved", fingerprints: approved ? fingerprint(s, projectId, reviewedFiles(s, t)) : undefined }, a);
  if (approved) {
    resolveFindings(s, projectId, taskId, true);
    completeReviewTasks(s, projectId, [taskId], "user");
  }
  closeUserReview(s, projectId, taskId, approved ? "Approve" : "Request changes", notes || null);
  if (t.assigned_agent)
    sendMessage(
      s,
      projectId,
      {
        recipient: t.assigned_agent,
        kind: "review_result",
        body: approved
          ? `The user approved "${t.title}" (${t.id}), so it's completed.${notes ? ` Notes: ${notes}` : ""}`
          : `The user reviewed "${t.title}" (${t.id}) and wants changes: ${notes}\nMake them, then ask for a review again.`,
        metadata: { task_id: t.id, ...(approved ? { no_wake: true } : {}) },
      },
      SYSTEM,
    );
  return getTask(s, projectId, taskId);
}

/** You answer a plan on the Plans tab: the same as answering its question in Your decisions. */
export function answerPlan(s: Studio, projectId: string, planId: string, input: { answer: string; notes?: string }, a: Actx = USER): Plan {
  if (a.actor !== "user") throw forbidden("Agents answer plans with plan_respond");
  const p = getPlan(s, projectId, planId);
  if (p.status !== "needs_user") throw conflict("This plan isn't waiting for you");
  const q = s.db.get<{ id: string; status: string }>("SELECT id, status FROM decisions WHERE project_id = ? AND ref_type = 'plan' AND ref_id = ? ORDER BY (status = 'open') DESC, created_at DESC, rowid DESC LIMIT 1", projectId, planId);
  if (!q) throw notFound("The question for this plan");
  // Dismissed in an older version, which left the plan waiting with no question to answer.
  if (q.status !== "open") s.db.run("UPDATE decisions SET status = 'open', answered_at = NULL WHERE id = ?", q.id);
  answerDecision(s, projectId, q.id, input, a);
  return getPlan(s, projectId, planId);
}

export function cancelDecision(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can cancel a decision");
  const d = getDecision(s, projectId, id);
  // A plan's question and the plan are one thing: closing the question cancels the plan.
  if (d.status === "open" && d.ref_type === "plan" && d.ref_id && getPlan(s, projectId, d.ref_id).status === "needs_user") {
    cancelPlan(s, projectId, d.ref_id, a);
    return getDecision(s, projectId, id);
  }
  s.db.run("UPDATE decisions SET status = 'cancelled', answered_at = ? WHERE id = ? AND status = 'open'", now(), id);
  if (d.kind === "review_deadlock") clearReviewAlert(s, projectId, d.title);
  s.emit({ topic: "team", project_id: projectId });
  return getDecision(s, projectId, id);
}

// ---------------- self-assessment and scorecards ----------------

export function selfAssess(s: Studio, projectId: string, taskId: string, input: { rating: number; notes?: string }, a: Actx & { actor: AgentId }) {
  const t = getTask(s, projectId, taskId);
  if (t.assigned_agent !== a.actor) throw forbidden("You can only rate your own task");
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 10) throw invalid("rating must be a whole number from 1 to 10");
  s.db.run(
    "INSERT INTO task_events (id, task_id, project_id, kind, actor, session_id, details, created_at) VALUES (?,?,?,?,?,?,?,?)",
    newId("tev"),
    t.id,
    projectId,
    "self_assessment",
    a.actor,
    a.sessionId,
    JSON.stringify({ rating: input.rating, notes: input.notes ?? "" }),
    now(),
  );
  s.emit({ topic: "tasks", project_id: projectId });
  return { ok: true, note: "Recorded. It's compared with the evidence once the task is done." };
}

export const SCORE_RULES =
  "Each completed task starts at 100. Minus 8 per extra review round (changes requested), 15 per blocking / 8 per major / 3 per minor finding, 15 if you (the user) asked for changes, 20 per time it was reopened after completion, 20 if it was completed without all acceptance criteria, and 5 per finding that repeats a mistake already in the skill journal. Looks you sent back with Try again aren't faults: together they cost at most 15, by how many of the task's looks needed changes (4 of 7 = 9). Never below 0. Self-ratings don't change the score; they're compared with it. Fewer than 3 tasks in a skill = not enough data.";

/** Who worked on a task, and when: from claiming it to passing it on or finishing it. */
export function taskSpans(s: Studio, taskId: string, end: string): { agent: AgentId; from: string; to: string }[] {
  const out: { agent: AgentId; from: string; to: string | null }[] = [];
  for (const e of s.db.all<{ kind: string; actor: string; created_at: string }>("SELECT kind, actor, created_at FROM task_events WHERE task_id = ? AND kind IN ('claim','transfer') ORDER BY created_at, rowid", taskId)) {
    const cur = out.at(-1);
    if (e.kind === "transfer") {
      if (cur && !cur.to) cur.to = e.created_at;
    } else if (isAgentName(e.actor) && (!cur || cur.to || cur.agent !== e.actor)) {
      if (cur && !cur.to) cur.to = e.created_at;
      out.push({ agent: e.actor as AgentId, from: e.created_at, to: null });
    }
  }
  return out.map((x) => ({ ...x, to: x.to ?? end }));
}

/** Did this agent really work on the task while it had it (files, progress, a review request, or a try it asked for help with), or only claim it and pass it on? */
export function didWorkOn(s: Studio, taskId: string, agent: string): boolean {
  if (s.db.get("SELECT 1 FROM task_events WHERE task_id = ? AND actor = ? AND (kind IN ('progress','help_request') OR (kind = 'review' AND json_extract(details, '$.verdict') = 'requested'))", taskId, agent)) return true;
  const projectId = s.db.get<{ p: string }>("SELECT project_id AS p FROM tasks WHERE id = ?", taskId)?.p ?? "";
  return taskSpans(s, taskId, now())
    .filter((x) => x.agent === agent)
    .some((x) => !!s.db.get("SELECT 1 FROM activity_logs WHERE project_id = ? AND actor = ? AND action = 'lock.acquire' AND created_at BETWEEN ? AND ? LIMIT 1", projectId, agent, x.from, x.to));
}

/** Minutes one agent worked on it (its own part, if it changed hands). */
export function minutesOn(s: Studio, taskId: string, end: string, agent: string): number | null {
  const mine = taskSpans(s, taskId, end).filter((x) => x.agent === agent);
  return mine.length ? Math.round(mine.reduce((n, x) => n + Date.parse(x.to) - Date.parse(x.from), 0) / 60_000) : null;
}

/** A finding that only passes on what you answered about a look ("Table: user answered Try again"): your taste, not a fault. */
const FROM_LOOK = /\btry again\b|\buser('s)?\b.{0,20}\b(answer(ed)?|look answers?)\b/i;
/** This task's look questions, one per thing shown, and which findings only pass on your answers to them. */
function looksOf(s: Studio, taskId: string) {
  const asked = s.db.all<{ id: string; title: string; answer: string | null }>("SELECT id, title, answer FROM decisions WHERE kind = 'concept_approval' AND ref_type = 'task' AND ref_id = ? ORDER BY created_at, rowid", taskId);
  const things: { titles: string[]; again: boolean }[] = [];
  for (const d of asked) {
    const t = things.find((x) => x.titles.some((o) => sameLook(o, d.title)));
    const again = /^try again/i.test(d.answer ?? "");
    if (t) t.titles.push(d.title), (t.again ||= again);
    else things.push({ titles: [d.title], again });
  }
  const again = things.filter((x) => x.again).length;
  return { total: things.length, again, about: (f: { title: string; details: string }) => again > 0 && (asked.some((d) => `${f.title} ${f.details}`.includes(d.id)) || FROM_LOOK.test(f.title)) };
}

export function scoreTask(s: Studio, task: Task): Scorecard | null {
  if (task.status !== "completed" || !task.assigned_agent || !task.completed_at || task.kind === "review") return null;
  const events = s.db.all<any>("SELECT kind, actor, details, created_at FROM task_events WHERE task_id = ? ORDER BY created_at, rowid", task.id).map((e) => ({ ...e, d: json<any>(e.details, {}) }));
  const reviews = events.filter((e) => e.kind === "review");
  const looks = looksOf(s, task.id);
  const all = s.db
    .all<{ severity: FindingSeverity; unverified: number; created_at: string; title: string; details: string; repeat_of: string | null }>("SELECT severity, unverified, created_at, title, details, repeat_of FROM review_findings WHERE task_id = ?", task.id)
    .map((f) => ({ ...f, look: looks.about(f) }));
  // Sent back only because the reviewer couldn't check something, or to pass on your answer about a
  // look (what comes with it is small): not a round the author caused.
  const onlyUnchecked = (at: string) => {
    const own = all.filter((f) => f.created_at <= at && Date.parse(at) - Date.parse(f.created_at) < 3000);
    return own.length > 0 && (own.every((f) => f.unverified) || (own.some((f) => f.look) && own.every((f) => f.look || f.unverified || f.severity === "minor" || f.severity === "nit")));
  };
  const rounds = reviews.filter((e) => e.d.verdict === "changes_requested" && e.actor !== "user" && !onlyUnchecked(e.created_at)).length;
  const userReview = [...reviews].reverse().find((e) => e.actor === "user" && e.d.verdict !== "requested");
  const userChanges = reviews.filter((e) => e.actor === "user" && e.d.verdict === "changes_requested").length;
  const reopened = events.filter((e) => e.kind === "reopened").length;
  const findings: Record<FindingSeverity, number> = { blocking: 0, major: 0, minor: 0, nit: 0 };
  for (const f of all) if (!f.unverified && !f.look) findings[f.severity]++;
  const met = task.acceptance_criteria.filter((c) => c.done).length;
  const total = task.acceptance_criteria.length;
  const breakdown: Scorecard["breakdown"] = [];
  const pen = (reason: string, points: number) => points && breakdown.push({ reason, points: -points });
  pen(`${rounds} extra review round(s)`, rounds * 8);
  pen(`${findings.blocking} blocking finding(s)`, findings.blocking * 15);
  pen(`${findings.major} major finding(s)`, findings.major * 8);
  pen(`${findings.minor} minor finding(s)`, findings.minor * 3);
  pen(`You asked for changes ${userChanges} time(s)`, userChanges * 15);
  if (all.some((f) => f.look)) pen(`${looks.again} of ${looks.total} look(s) needed changes`, Math.round((15 * looks.again) / looks.total));
  pen(`Reopened ${reopened} time(s) after completion`, reopened * 20);
  pen("Completed without all acceptance criteria (override)", task.completion_override ? 20 : 0);
  const repeats = all.filter((f) => f.repeat_of && !f.look).length;
  pen(`${repeats} repeated mistake(s) already in the skill journal`, repeats * 5);
  const score = Math.max(0, 100 + breakdown.reduce((n, b) => n + b.points, 0));
  const self = [...events].reverse().find((e) => e.kind === "self_assessment" && e.actor === task.assigned_agent);
  return {
    task_id: task.id,
    title: task.title,
    agent_id: task.assigned_agent,
    skill_area: task.skill_area ?? "unspecified",
    completed_at: task.completed_at,
    score,
    breakdown,
    criteria: { met, total, override: task.completion_override },
    review_rounds: rounds,
    findings,
    reopened,
    user_verdict: userReview ? userReview.d.verdict : null,
    user_changes: userChanges,
    self_rating: self ? self.d.rating : null,
    calibration: self ? self.d.rating * 10 - score : null,
    handed_off_from: task.handed_off_from,
    minutes: minutesOn(s, task.id, task.completed_at, task.assigned_agent),
    repeat_mistakes: repeats,
  };
}

export function scorecards(s: Studio, projectId: string | null): Scorecard[] {
  const tasks = projectId
    ? listTasks(s, projectId, {}).filter((t) => t.status === "completed")
    : s.db.all<any>("SELECT id, project_id FROM tasks WHERE status = 'completed'").map((r) => getTask(s, r.project_id, r.id));
  return tasks
    .map((t) => scoreTask(s, t))
    .filter((x): x is Scorecard => !!x)
    .sort((a, b) => b.completed_at.localeCompare(a.completed_at));
}

const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

/** Latest 3 scores minus the first 3 (oldest first), with 4+ tasks: positive = getting better. */
function trendOf(cards: Scorecard[]): number | null {
  if (cards.length < 4) return null;
  const old = [...cards].sort((a, b) => a.completed_at.localeCompare(b.completed_at));
  const first = avg(old.slice(0, 3).map((c) => c.score))!;
  const last = avg(old.slice(-3).map((c) => c.score))!;
  return Math.round((last - first) * 10) / 10;
}

/**
 * Per agent: one "all" row, then one row per skill area. Built from every project: how good an
 * agent is at frontend work doesn't depend on which project it was in.
 */
export function trackRecords(s: Studio): TrackRecord[] {
  const cards = scorecards(s, null);
  const out: TrackRecord[] = [];
  for (const agent of AGENT_IDS) {
    const mine = cards.filter((c) => c.agent_id === agent);
    const areas: TrackRecord["skill_area"][] = ["all", ...new Set(mine.map((c) => c.skill_area))];
    for (const area of areas) {
      const set = area === "all" ? mine : mine.filter((c) => c.skill_area === area);
      const enough = set.length >= 3;
      out.push({
        agent_id: agent,
        skill_area: area,
        tasks: set.length,
        avg_score: enough ? avg(set.map((c) => c.score)) : null,
        avg_review_rounds: enough ? avg(set.map((c) => c.review_rounds)) : null,
        blocking_findings: set.reduce((n, c) => n + c.findings.blocking, 0),
        reopened: set.reduce((n, c) => n + c.reopened, 0),
        avg_calibration: avg(set.filter((c) => c.calibration !== null).map((c) => c.calibration!)),
        enough_data: enough,
        trend: trendOf(set),
        repeat_mistakes: set.reduce((n, c) => n + (c.repeat_mistakes ?? 0), 0),
      });
    }
  }
  return out;
}

/** A short block for project_get_context. */
export function collabContext(s: Studio, projectId: string, opts: { rulesGiven?: boolean } = {}) {
  const c = getCollabSettings(s, projectId);
  const cards = getCapabilities(s, projectId);
  return {
    // The project's rule set (Base + its kind of project), with these Team settings filled in.
    protocol: opts.rulesGiven
      ? ["You were given the rules at the start of this conversation."]
      : rulesInFile(s, projectId) ? ["Your rules are in the project folder's CLAUDE.md / AGENTS.md (already loaded by your CLI)."] : renderRules(s, projectId).split("\n"),
    approval_policy: c.approval_policy,
    capabilities_shared: Object.fromEntries(AGENT_IDS.map((a) => [a, cards[a]?.updated_at ?? null])),
    active_plans: listPlans(s, projectId, { activeOnly: true }).map((p) => ({ id: p.id, title: p.title, status: p.status, round: p.round, proposed_by: p.proposed_by })),
    open_decisions: listDecisions(s, projectId, { openOnly: true }).map((d) => ({ id: d.id, title: d.title, kind: d.kind })),
  };
}

/** The agent whose current conversation a system notice belongs in (so it isn't dumped in General). */
function threadAgent(who: string): AgentId | undefined {
  return (AGENT_IDS as readonly string[]).includes(who) ? (who as AgentId) : undefined;
}
