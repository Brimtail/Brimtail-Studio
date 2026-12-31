// The learning loop: a journal per skill (VFX, modelling, rigging, planning...) of lessons and
// examples, filled automatically from what really happened (review findings, the user's feedback,
// help requests, chat corrections, what worked / what didn't at completion, approved work), and
// handed back to the agents before each task in that skill.
//
// Journal entries are ordinary memories (category "lesson" or "example", group "Skills/<skill>"),
// so they show up in the vault, the graph and search like everything else. This improves the
// agents' work by giving them their own track record; it does not change the model itself.
import type { AgentId, Memory, ServedLesson, SkillArea, Task, TaskLessons } from "@brimtail/shared-types";
import { AGENT_IDS, SKILL_AREAS } from "@brimtail/shared-types";
import { invalid, notFound } from "../errors.js";
import { now } from "../db.js";
import { SYSTEM, type Actx, type Studio } from "../studio.js";
import { createMemory, ftsQuery, getMemory } from "./memories.js";
import { currentConversation } from "./messages.js";
import { listPlaybooks } from "./playbooks.js";
import { getAccess, searchLibrary } from "./library.js";
import { overlap, words } from "../textSim.js";

export const SKILLS_PATH = "Skills";
/** About 600 tokens (4 characters each) of lessons and examples per task. */
const BUDGET_CHARS = 2400;

// ---------------- Which skill a task is ----------------

const SKILL_WORDS: [SkillArea, RegExp][] = [
  ["vfx", /\b(vfx|particles?|effects?|slash|explosions?|trails?|shaders?|glow|sparks?|beams?)\b/gi],
  ["rigging", /\b(rig|rigs|rigging|rigged|bones?|armatures?|skinning|weight paint\w*)\b/gi],
  ["animation", /\b(animat\w*|keyframes?|walk cycles?|idle (?:loop|cycle|pose|stance)s?|run cycles?|poses)\b/gi],
  ["3d_modeling", /\b(model(l)?ing|models?|meshe?s?|blender|sculpt\w*|low[- ]?poly|uvs?|textur\w*|materials?)\b/gi],
  ["game_scripting", /\b(lua|luau|scripts?|scripting|server ?script|local ?script|module ?script|game logic|remote ?events?)\b/gi],
  ["level_design", /\b(levels?|maps?|terrain|world ?building|spawn points?|obby)\b/gi],
  ["image_generation", /\b(concept art|concepts?|image generation|generated? images?|icons?|thumbnails?|sprites?)\b/gi],
  ["testing", /\b(tests?|testing|qa|verify|verification|playtest\w*)\b/gi],
  ["debugging", /\b(bugs?|fix|fixes|crash\w*|errors?|debug\w*|broken)\b/gi],
  ["ui", /\b(ui|buttons?|menus?|hud|gui|screens?)\b/gi],
  ["frontend", /\b(react|css|components?|pages?|frontend|html)\b/gi],
  ["backend", /\b(api|server|database|sql|endpoints?|backend)\b/gi],
  ["documentation", /\b(docs?|readme|documentation|write[- ]?ups?|guides?)\b/gi],
  ["security", /\b(security|auth\w*|passwords?|encrypt\w*|permissions?)\b/gi],
  ["devops", /\b(deploy\w*|installers?|ci|pipelines?|packag\w*)\b/gi],
  ["design", /\b(design|mockups?|wireframes?|styles?|look and feel)\b/gi],
  ["research", /\b(research|investigat\w*|compare|comparison)\b/gi],
  ["architecture", /\b(architecture|structure|refactor\w*)\b/gi],
  ["planning", /\b(plan|plans|planning|roadmap|milestones?|split the work)\b/gi],
];

/** The skill a piece of text is about: the one with the most matching words, else "general". */
export function inferSkill(text: string): SkillArea {
  let best: SkillArea = "general";
  let most = 0;
  for (const [skill, re] of SKILL_WORDS) {
    const n = text.match(re)?.length ?? 0;
    if (n > most) (most = n), (best = skill);
  }
  return best;
}

export function skillOf(t: Pick<Task, "title" | "description" | "skill_area">): SkillArea {
  return (t.skill_area as SkillArea | null) ?? inferSkill(`${t.title} ${t.description ?? ""}`);
}

// ---------------- Writing to the journals ----------------

export type LessonSource = "review" | "user_feedback" | "user_correction" | "help" | "completion" | "agent_note" | "approved_work" | "plan_feedback";
export type LessonKind = "lesson" | "example";

export interface LessonInput {
  skill: string;
  title: string;
  text: string;
  source: LessonSource;
  kind?: LessonKind;
  /** blocking / major / minor / nit for review findings; "user" for your own feedback. */
  severity?: string;
  /** "avoid" = a mistake not to repeat; "do" = something that worked. */
  polarity?: "avoid" | "do";
  task_id?: string | null;
  agent?: AgentId | null;
  files?: string[];
  attachments?: string[];
  verification?: Memory["verification"];
  /** Always a new entry (one per task), never merged into a similar one. */
  unique?: boolean;
  /** An agent's own note about something that went wrong (its other notes are tips). */
  mistake?: boolean;
}

const cleanSkill = (skill: string) => ((SKILL_AREAS as readonly string[]).includes(skill) ? skill : "general");
const journalPath = (skill: string) => `${SKILLS_PATH}/${skill}`;
const props = (m: { properties?: Record<string, string> }) => m.properties ?? {};
const num = (v: string | undefined) => Number(v ?? 0) || 0;
const TRIVIAL = /^\s*(n\/?a|none|nothing|no|-|ok|fine|nothing (went )?wrong|all good)\.?\s*$/i;

/** An entry already in this skill's journal that says the same thing. */
function findSame(s: Studio, projectId: string, skill: string, kind: LessonKind, title: string, text: string): any | null {
  const rows = s.db.all<any>(
    "SELECT id, title, content, properties FROM memories WHERE project_id = ? AND category = ? AND path = ? AND archived = 0 AND locked = 0",
    projectId,
    kind,
    journalPath(skill),
  );
  const tw = words(title);
  const all = words(`${title} ${text}`);
  let best: any = null;
  let bestScore = 0;
  for (const r of rows) {
    const score = Math.max(overlap(tw, words(r.title)), overlap(all, words(`${r.title} ${r.content}`)));
    if (score > bestScore) (bestScore = score), (best = r);
  }
  return bestScore >= 0.5 ? best : null;
}

/** Feedback on the same task that was given before the agent handed that work in again. */
function sameRound(s: Studio, input: LessonInput, p: Record<string, string>, updated: string): boolean {
  if (!input.task_id || !["review", "user_feedback"].includes(input.source) || !["review", "user_feedback"].includes(p.source ?? "")) return false;
  if (p.task !== input.task_id && p.last_task !== input.task_id) return false;
  const seen = p.last_seen || updated;
  return !(
    s.db.get("SELECT 1 FROM task_events WHERE task_id = ? AND kind = 'review' AND json_extract(details, '$.verdict') = 'requested' AND created_at > ?", input.task_id, seen) ||
    s.db.get("SELECT 1 FROM decisions WHERE ref_type = 'task' AND ref_id = ? AND kind = 'concept_approval' AND created_at > ?", input.task_id, seen)
  );
}

/**
 * Adds a lesson or example to its skill journal. The same lesson again is not a new entry: its
 * repeat count goes up (a mistake made twice is worth more attention than one made once).
 */
export function recordLesson(s: Studio, projectId: string, input: LessonInput): { memory_id: string; repeat: boolean; repeats: number } | null {
  const text = (input.text ?? "").trim();
  const title = (input.title ?? "").trim().slice(0, 200);
  if (!title || TRIVIAL.test(text || title)) return null;
  const skill = cleanSkill(input.skill);
  const kind = input.kind ?? "lesson";
  const same = input.unique ? null : findSame(s, projectId, skill, kind, title, text);
  const t = now();
  if (same) {
    const p = JSON.parse(same.properties || "{}");
    // The same words about another part of the same work, before the agent had a chance to use them
    // (four models sent back at once): one lesson, not a mistake made again.
    const again = !sameRound(s, input, p, same.updated_at);
    const repeats = num(p.repeats) + (again ? 1 : 0);
    const sources = [...new Set([...(p.sources ?? "").split(",").filter(Boolean), input.source])].join(",");
    const next = { ...p, repeats: String(repeats), sources, last_seen: t, ...(input.task_id ? { last_task: input.task_id } : {}) };
    // A worse severity than before sticks.
    if (input.severity && sevWeight(input.severity) > sevWeight(p.severity)) next.severity = input.severity;
    const content = input.task_id && !same.content.includes(input.task_id) ? `${same.content}\n- Again on ${input.task_id}${text && text !== same.content ? `: ${text.slice(0, 300)}` : ""}` : same.content;
    s.db.run("UPDATE memories SET properties = ?, content = ?, updated_at = ? WHERE id = ?", JSON.stringify(next), content, t, same.id);
    s.emit({ topic: "memories", project_id: projectId });
    return { memory_id: same.id, repeat: again, repeats };
  }
  const properties: Record<string, string> = {
    skill,
    source: input.source,
    sources: input.source,
    repeats: "1",
    severity: input.severity ?? (input.source === "user_feedback" || input.source === "user_correction" ? "user" : "minor"),
    polarity: input.polarity ?? (kind === "example" ? "do" : "avoid"),
    last_seen: t,
  };
  if (input.mistake) properties.mistake = "1";
  if (input.task_id) properties.task = input.task_id;
  if (input.agent) properties.agent = input.agent;
  if (input.files?.length) properties.files = input.files.slice(0, 20).join(", ").slice(0, 300);
  const { memory } = createMemory(
    s,
    projectId,
    {
      title,
      content: text || title,
      category: kind,
      path: journalPath(skill),
      properties,
      tags: ["skill-journal", skill],
      verification: input.verification ?? (input.source === "user_feedback" || input.source === "user_correction" || input.source === "approved_work" ? "confirmed" : "unverified"),
      attachments: input.attachments,
      conversation_id: currentConversation(s, projectId)?.id ?? null,
    },
    SYSTEM,
  );
  return { memory_id: memory.id, repeat: false, repeats: 1 };
}

function sevWeight(sev: string | undefined): number {
  return { blocking: 2, user: 2, major: 1.5, minor: 0.7, nit: 0.2 }[sev ?? ""] ?? 0.5;
}

// ---------------- Handing lessons over ----------------

interface Candidate {
  m: any;
  p: Record<string, string>;
  score: number;
}

/** The lessons and examples most worth reading before this task, within about 600 tokens. */
export function lessonsFor(s: Studio, projectId: string, task: Task, opts: { record?: AgentId | null } = {}): TaskLessons {
  const skill = skillOf(task);
  const taskWords = words(`${task.title} ${task.description} ${task.acceptance_criteria.map((c) => c.text).join(" ")}`);
  const rows = s.db.all<any>(
    "SELECT id, title, content, category, verification, properties, created_at, updated_at FROM memories WHERE project_id = ? AND category IN ('lesson','example') AND archived = 0 AND locked = 0 AND review_status <> 'rejected' AND verification <> 'outdated'",
    projectId,
  );
  const feedback = new Map<string, { bad: number; good: number }>();
  for (const f of s.db.all<any>("SELECT memory_id, SUM(useful = 0) bad, SUM(useful = 1) good FROM lesson_serves WHERE project_id = ? GROUP BY memory_id", projectId))
    feedback.set(f.memory_id, { bad: Number(f.bad ?? 0), good: Number(f.good ?? 0) });
  const nowMs = Date.now();
  const scored: Candidate[] = [];
  for (const m of rows) {
    const p = JSON.parse(m.properties || "{}");
    const sameSkill = p.skill === skill;
    const sim = overlap(taskWords, words(`${m.title} ${m.content}`));
    // Only what's about this skill, or clearly about this task's subject.
    if (!sameSkill && sim < 0.08) continue;
    const fb = feedback.get(m.id) ?? { bad: 0, good: 0 };
    const days = (nowMs - Date.parse(p.last_seen || m.updated_at || m.created_at)) / 86_400_000;
    const trust = m.verification === "confirmed" ? 1 : m.verification === "assumption" ? 0.3 : 0.6;
    const score =
      (sameSkill ? 3 : p.skill === "general" ? 0.5 : 0) +
      sim * 6 +
      Math.log2(1 + num(p.repeats)) +
      sevWeight(p.severity) +
      trust +
      1 / (1 + days / 30) -
      fb.bad * 1.5 +
      fb.good * 0.5;
    if (score > 0) scored.push({ m, p, score });
  }
  scored.sort((a, b) => b.score - a.score);
  let left = BUDGET_CHARS;
  const take = (c: Candidate, max: number): ServedLesson | null => {
    const text = c.m.content.length > max ? c.m.content.slice(0, max - 1) + "…" : c.m.content;
    const cost = c.m.title.length + text.length + 20;
    if (cost > left) return null;
    left -= cost;
    return {
      id: c.m.id,
      kind: c.m.category,
      skill: c.p.skill ?? "general",
      title: c.m.title,
      text,
      repeats: num(c.p.repeats) || 1,
      severity: c.p.severity ?? "minor",
      ...(c.p.files ? { files: c.p.files.split(", ") } : {}),
    };
  };
  // The best two examples first (they're longer), then as many lessons as fit.
  const examples = scored.filter((c) => c.m.category === "example").slice(0, 2).map((c) => take(c, 700)).filter((x): x is ServedLesson => !!x);
  const checklist: ServedLesson[] = [];
  for (const c of scored.filter((c) => c.m.category === "lesson")) {
    if (checklist.length >= 10) break;
    const l = take(c, 240);
    if (l) checklist.push(l);
  }
  if (opts.record) {
    const t = now();
    for (const l of [...checklist, ...examples])
      s.db.run("INSERT OR IGNORE INTO lesson_serves (project_id, task_id, memory_id, agent, served_at) VALUES (?,?,?,?,?)", projectId, task.id, l.id, opts.record, t);
  }
  const note =
    checklist.length || examples.length
      ? `From the "${skill}" journal: mistakes not to repeat (repeats = how often each came up) and the best past examples. Check your work against the checklist before asking for review. If one didn't help, say so with lesson_feedback.`
      : `Nothing in the "${skill}" journal yet. What you learn on this task (review findings, what worked / what didn't) starts it.`;
  return { skill, checklist, examples, note };
}

/** The agent says whether a lesson it was given helped. Unhelpful ones drop down the list. */
export function lessonFeedback(s: Studio, projectId: string, input: { task_id: string; memory_id: string; useful: boolean }, a: Actx & { actor: AgentId }) {
  const r = s.db.run(
    "UPDATE lesson_serves SET useful = ? WHERE project_id = ? AND task_id = ? AND memory_id = ? AND agent = ?",
    input.useful ? 1 : 0,
    projectId,
    input.task_id,
    input.memory_id,
    a.actor,
  );
  if (!Number(r.changes)) throw notFound("That lesson wasn't handed to you for that task");
  s.log(a, projectId, "lesson.feedback", { type: "memory", id: input.memory_id }, { useful: input.useful, task_id: input.task_id });
  return { ok: true };
}

/** Lessons handed over for this task (to spot a repeat of a mistake the agent was warned about). */
export function servedFor(s: Studio, taskId: string): Set<string> {
  return new Set(s.db.all<{ memory_id: string }>("SELECT memory_id FROM lesson_serves WHERE task_id = ?", taskId).map((r) => r.memory_id));
}

// ---------------- Hooks: where lessons come from ----------------

/**
 * Review findings go into the task's skill journal. A finding that repeats a mistake already in the
 * journal is flagged (repeat_of); one the agent was warned about for this very task counts double.
 */
export function learnFromFindings(s: Studio, projectId: string, task: Task, findings: { id: string; severity: string; title: string; details?: string; file?: string | null; proposed_fix?: string | null }[], reviewer: string) {
  const out: { finding_id: string; title: string; lesson_id: string; repeats: number; warned: boolean }[] = [];
  const skill = skillOf(task);
  const warned = servedFor(s, task.id);
  for (const f of findings) {
    if (f.severity === "nit") continue;
    const text = [f.details, f.file ? `File: ${f.file}` : "", f.proposed_fix ? `Fix: ${f.proposed_fix}` : ""].filter(Boolean).join("\n");
    const r = safe(() =>
      recordLesson(s, projectId, {
        skill,
        title: f.title,
        text,
        source: reviewer === "user" ? "user_feedback" : "review",
        severity: f.severity,
        task_id: task.id,
        agent: (AGENT_IDS as readonly string[]).includes(task.assigned_agent ?? "") ? task.assigned_agent : null,
        files: f.file ? [f.file] : [],
      }),
    );
    if (!r?.repeat) continue;
    s.db.run("UPDATE review_findings SET repeat_of = ? WHERE id = ?", r.memory_id, f.id);
    const wasWarned = warned.has(r.memory_id);
    if (wasWarned) {
      const m = getMemory(s, projectId, r.memory_id);
      const p = { ...props(m), ignored: String(num(props(m).ignored) + 1) };
      s.db.run("UPDATE memories SET properties = ? WHERE id = ?", JSON.stringify(p), r.memory_id);
    }
    out.push({ finding_id: f.id, title: f.title, lesson_id: r.memory_id, repeats: r.repeats, warned: wasWarned });
  }
  return out;
}

/** A review's notes when changes are requested (the user's own review counts as your feedback). */
export function learnFromReview(s: Studio, projectId: string, task: Task, verdict: string, notes: string, reviewer: string) {
  // An agent asking for changes must list findings, and those are learned one by one (learnFromFindings).
  if (verdict === "changes_requested" && reviewer === "user" && notes?.trim())
    safe(() =>
      recordLesson(s, projectId, {
        skill: skillOf(task),
        title: firstLine(notes),
        text: notes,
        source: "user_feedback",
        severity: "user",
        task_id: task.id,
        agent: task.assigned_agent,
      }),
    );
  if (verdict === "approved" && task.status === "completed") safe(() => keepExample(s, projectId, task));
}

/** Approved work is kept as an example: what was asked, what was done, which files. */
export function keepExample(s: Studio, projectId: string, task: Task) {
  if (task.kind === "review") return null;
  // One example per task (approval and completion can both get here).
  if (s.db.get("SELECT 1 FROM memories WHERE project_id = ? AND json_extract(properties, '$.task') = ? AND json_extract(properties, '$.source') = 'approved_work'", projectId, task.id)) return null;
  const done = s.db.get<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'completed' ORDER BY created_at DESC LIMIT 1", task.id);
  const summary = done ? JSON.parse(done.details || "{}").summary ?? "" : task.progress ?? "";
  const arts = s.db.all<{ id: string }>("SELECT id FROM artifacts WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC LIMIT 5", projectId, task.id).map((r) => r.id);
  const text = [
    `Task: ${task.title}`,
    task.description ? `Asked: ${task.description.slice(0, 600)}` : "",
    task.acceptance_criteria.length ? `Done when: ${task.acceptance_criteria.map((c) => c.text).join("; ")}` : "",
    summary ? `What was done: ${String(summary).slice(0, 1200)}` : "",
    task.related_files.length ? `Files: ${task.related_files.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return recordLesson(s, projectId, {
    skill: skillOf(task),
    kind: "example",
    title: `Approved: ${task.title}`,
    text,
    source: "approved_work",
    unique: true,
    task_id: task.id,
    agent: task.assigned_agent,
    files: task.related_files,
    attachments: arts,
  });
}

/** "Nothing went wrong" in any of its usual wordings. */
const NOTHING_WRONG = /^\s*(n\/?a|none|no|-|ok|fine|all good|nothing|nothing (really |that )?(went wrong|failed|broke)|no (?:(?:further|more|other|new|real|big|major) )?(?:[a-z]+ )?(issues?|problems?|errors?|blockers?|mistakes?)( at all)?|everything (worked|went fine|went well))[.!]*\s*$/i;

/**
 * "What worked / what didn't", required when an agent completes a task. Every finished task leaves
 * an entry (your rule): a mistake to avoid, what worked, and for a clean run a "Clean run" entry
 * saying what was done and where to start next time.
 */
export function learnFromCompletion(s: Studio, projectId: string, task: Task, input: { what_worked?: string; what_didnt?: string; summary?: string }, agent: AgentId) {
  const skill = skillOf(task);
  const didnt = input.what_didnt?.trim() ?? "";
  const worked = input.what_worked?.trim() ?? "";
  // Each problem is its own lesson, so the second one isn't hidden under the first one's title.
  const problems = didnt
    .split(/\r?\n/)
    .map((x) => x.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter((x) => x && !NOTHING_WRONG.test(x) && !NOTHING_WRONG.test(x.split(/(?<=[.!])\s/)[0]));
  const clean = !problems.length;
  for (const p of problems) safe(() => recordLesson(s, projectId, { skill, title: firstLine(p), text: p, source: "completion", polarity: "avoid", task_id: task.id, agent }));
  if (worked && !NOTHING_WRONG.test(worked))
    safe(() => recordLesson(s, projectId, { skill, title: `Worked: ${firstLine(worked)}`, text: [worked, helpAsked(s, task.id)].filter(Boolean).join("\n"), source: "completion", polarity: "do", task_id: task.id, agent }));
  if (clean)
    safe(() =>
      recordLesson(s, projectId, {
        skill,
        title: `Clean run: ${task.title}`.slice(0, 200),
        text: [
          "Nothing went wrong on this task.",
          worked ? `What worked: ${worked}` : "",
          input.summary?.trim() ? `What was done: ${input.summary.trim().slice(0, 1200)}` : "",
          task.acceptance_criteria.length ? `Done when: ${task.acceptance_criteria.map((c) => c.text).join("; ")}` : "",
          task.related_files.length ? `Start from: ${task.related_files.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
        source: "completion",
        polarity: "do",
        task_id: task.id,
        agent,
        unique: true,
      }),
    );
}

/**
 * Every finished task leaves a lesson. When an approval closed it before its agent wrote one, Brimtail
 * writes it from what's known: what was done, and how the review went.
 */
export function leaveLesson(s: Studio, projectId: string, task: Task) {
  if (task.kind === "review" || !task.assigned_agent) return;
  const has = s.db.get(
    "SELECT 1 FROM memories WHERE project_id = ?1 AND category = 'lesson' AND (json_extract(properties, '$.task') = ?2 OR json_extract(properties, '$.last_task') = ?2)",
    projectId,
    task.id,
  );
  if (has) return;
  const ask = s.db.get<any>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'review' AND json_extract(details, '$.verdict') = 'requested' ORDER BY rowid DESC LIMIT 1", task.id);
  const summary = (ask ? JSON.parse(ask.details || "{}").notes : "") || task.progress || "";
  learnFromCompletion(s, projectId, task, { summary }, task.assigned_agent as AgentId);
}

/** What the task's help requests were about, for the lesson once it's solved (a question isn't a lesson; its answer is). */
function helpAsked(s: Studio, taskId: string): string {
  return s.db
    .all<{ details: string }>("SELECT details FROM task_events WHERE task_id = ? AND kind = 'help_request' ORDER BY rowid", taskId)
    .map((e) => JSON.parse(e.details || "{}"))
    .map((d) => `Problem: ${d.problem}\nDidn't work: ${d.tried}`)
    .join("\n");
}

/** The other agent did the check its author couldn't: how it managed goes into the journal. */
export function learnFromCheck(s: Studio, projectId: string, task: Task, notes: string, reviewer: AgentId) {
  const asked = helpAsked(s, task.id);
  if (!asked || !notes?.trim() || task.handed_off_from) return; // (handed over: its finisher writes the lesson)
  safe(() => recordLesson(s, projectId, { skill: skillOf(task), title: `Solved: ${firstLine(notes)}`, text: `${asked}\nWhat worked: ${notes}`, source: "help", polarity: "do", severity: "major", task_id: task.id, agent: reviewer }));
}

/** Lessons this agent was handed for the task and hasn't rated yet (not ones this same task taught). */
export function unratedLessons(s: Studio, taskId: string, agent: AgentId): { id: string; title: string }[] {
  return s.db.all<{ id: string; title: string }>("SELECT m.id, m.title FROM lesson_serves l JOIN memories m ON m.id = l.memory_id WHERE l.task_id = ? AND l.agent = ? AND l.useful IS NULL AND m.archived = 0 AND COALESCE(json_extract(m.properties, '$.task'), '') <> l.task_id", taskId, agent);
}

/** Ratings given with a review request or completion. Ids that weren't handed over are ignored. */
export function rateLessons(s: Studio, projectId: string, taskId: string, agent: AgentId, list: { lesson_id: string; helped: boolean }[] | undefined) {
  for (const x of list ?? [])
    s.db.run("UPDATE lesson_serves SET useful = ? WHERE project_id = ? AND task_id = ? AND memory_id = ? AND agent = ?", x.helped ? 1 : 0, projectId, taskId, x.lesson_id, agent);
}

/** The user's "Try again" / "Do it this way" answer (with notes) is feedback for that skill. */
export function learnFromAnswer(s: Studio, projectId: string, task: Task | null, answer: string, notes: string | undefined, skillHint?: string) {
  if (!notes?.trim() || /^(looks good|skip|i'?ll handle)/i.test(answer)) return;
  safe(() =>
    recordLesson(s, projectId, {
      skill: task ? skillOf(task) : skillHint ?? inferSkill(notes),
      title: firstLine(notes),
      text: `${answer}: ${notes}`,
      source: "user_feedback",
      severity: "user",
      task_id: task?.id ?? null,
      agent: task?.assigned_agent ?? null,
    }),
  );
}

/** Changes asked for on a plan go into the planning journal. */
export function learnFromPlanResponse(s: Studio, projectId: string, verdict: string, notes: string, by: string) {
  if (verdict === "agree" || !notes?.trim()) return;
  safe(() =>
    recordLesson(s, projectId, { skill: "planning", title: firstLine(notes), text: notes, source: by === "user" ? "user_feedback" : "plan_feedback", severity: by === "user" ? "user" : "major" }),
  );
}

const CORRECTION = /\b(don'?t|do not|didn'?t|stop|wrong|instead|not what i|not like that|should(n'?t)? (be|have)|that'?s not|never|redo|fix (it|this|that)|too (big|small|bright|dark|fast|slow))\b/i;

/**
 * You correct an agent in chat while it's working on a task: that's feedback for the task's skill.
 * Only clear corrections count, and only when the agent it's for has a task in progress.
 */
export function learnFromChat(s: Studio, projectId: string, body: string, recipient: string | null) {
  // Mentioning the emergency stop button alone is not feedback on the work.
  const said = body?.replace(/\b(emergency|the) stop( button)?\b|\bstop button\b/gi, "") ?? "";
  if (!said.trim() || body.length > 2000 || !CORRECTION.test(said)) return;
  const agents = recipient && (AGENT_IDS as readonly string[]).includes(recipient) ? [recipient] : [...AGENT_IDS];
  const t = s.db.get<any>(
    `SELECT id, title, description, skill_area, assigned_agent FROM tasks WHERE project_id = ? AND status = 'in_progress' AND assigned_agent IN (${agents.map(() => "?").join(",")}) ORDER BY updated_at DESC LIMIT 1`,
    projectId,
    ...agents,
  );
  if (!t) return;
  safe(() =>
    recordLesson(s, projectId, {
      skill: skillOf(t),
      title: firstLine(body),
      text: `Your correction while "${t.title}" was in progress: ${body}`,
      source: "user_correction",
      severity: "user",
      task_id: t.id,
      agent: t.assigned_agent,
    }),
  );
}

// ---------------- Overview for a broad request ----------------

/** Each skill's journal size: what Brimtail has learned so far. */
export function skillIndex(s: Studio, projectId: string) {
  const rows = s.db.all<any>(
    "SELECT path, category, COUNT(*) n, SUM(CASE WHEN COALESCE(json_extract(properties, '$.polarity'), 'avoid') = 'do' AND json_extract(properties, '$.mistake') IS NULL THEN 1 ELSE CAST(COALESCE(json_extract(properties, '$.repeats'), '1') AS INTEGER) END) reps FROM memories WHERE project_id = ? AND path LIKE 'Skills/%' AND archived = 0 GROUP BY path, category",
    projectId,
  );
  const out = new Map<string, { skill: string; lessons: number; examples: number; repeats: number }>();
  for (const r of rows) {
    const skill = String(r.path).slice(SKILLS_PATH.length + 1);
    const e = out.get(skill) ?? { skill, lessons: 0, examples: 0, repeats: 0 };
    if (r.category === "example") e.examples += Number(r.n);
    else (e.lessons += Number(r.n)), (e.repeats += Number(r.reps ?? 0) - Number(r.n));
    out.set(skill, e);
  }
  return [...out.values()].sort((a, b) => b.lessons + b.examples - (a.lessons + a.examples));
}

/**
 * For a broad request ("make a racing game"): the playbooks that match, what each skill journal
 * holds, the planning lessons, and the closest memories. Targeted lessons then come per task.
 */
export function overviewFor(s: Studio, projectId: string, text: string) {
  const w = words(text);
  const playbooks = listPlaybooks(s, projectId)
    .map((p: any) => ({ p, sim: overlap(w, words(`${p.title} ${p.applies_to} ${p.summary}`)) }))
    .filter((x) => x.sim > 0.05)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, 3)
    .map(({ p }) => ({ id: p.id, title: p.title, applies_to: p.applies_to }));
  const planning = lessonsFor(s, projectId, { id: "", title: text, description: "", skill_area: "planning", acceptance_criteria: [] } as unknown as Task).checklist.slice(0, 5);
  let closest: { id: string; title: string; category: string }[] = [];
  try {
    // Any of the request's words, best match first (a broad request rarely matches every word).
    const q = ftsQuery([...w].slice(0, 16).join(" "), "or");
    closest = q
      ? s.db.all<any>(
          `SELECT m.id, m.title, m.category FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
            WHERE memories_fts MATCH ? AND m.project_id = ? AND m.archived = 0 AND m.locked = 0 AND m.review_status <> 'rejected'
              AND m.category NOT IN ('lesson','example') AND m.path <> 'Chats'
            ORDER BY bm25(memories_fts, 5.0, 1.0, 2.0) LIMIT 5`,
          q,
          projectId,
        )
      : [];
  } catch {
    closest = [];
  }
  const skills = skillIndex(s, projectId);
  // The shared library, when the user allowed this project to read it.
  const library =
    getAccess(s, projectId) === "off"
      ? null
      : searchLibrary(s, { query: text, limit: 5 }).map((it) => ({ id: it.id, kind: it.kind, title: it.title, skill: it.skill, from_project: it.source_project_name }));
  return {
    ...(library ? { shared_library: library } : {}),
    likely_skills: [...new Set(SKILL_WORDS.filter(([, re]) => (text.match(re)?.length ?? 0) > 0).map(([k]) => k))].slice(0, 6),
    playbooks,
    skill_index: skills,
    planning_lessons: planning.map((l) => ({ id: l.id, title: l.title, repeats: l.repeats })),
    closest_memories: closest,
    note: "Overview for a broad request: start from a matching playbook if there is one, plan with the planning lessons in mind, and give every task a skill_area. If shared_library has matches, copy the useful ones in (library_copy) before planning. Targeted lessons for each task come when you claim it.",
  };
}

// ---------------- Trends and the agents' own learning ----------------

/** Something that went wrong, not a tip: an agent's own note only counts when it said it was a mistake. */
export function isMistake(p: Record<string, string>, title: string) {
  if (p.polarity === "do" || NOTHING_WRONG.test(title)) return false;
  return p.source !== "agent_note" || p.mistake === "1" || (num(p.repeats) || 1) > 1;
}

/** Per agent and skill: what the journals say (counts, top repeated mistakes, repeat findings). */
export function learnedFor(s: Studio, projectId: string, agent: AgentId) {
  const rows = s.db.all<any>(
    "SELECT id, title, category, properties FROM memories WHERE project_id = ? AND path LIKE 'Skills/%' AND archived = 0 AND json_extract(properties, '$.agent') = ?",
    projectId,
    agent,
  );
  const by = new Map<string, { skill: string; lessons: number; examples: number; top_mistakes: { title: string; repeats: number }[] }>();
  for (const r of rows) {
    const p = JSON.parse(r.properties || "{}");
    const e = by.get(p.skill) ?? { skill: p.skill, lessons: 0, examples: 0, top_mistakes: [] as { title: string; repeats: number }[] };
    if (r.category === "example") e.examples++;
    else {
      e.lessons++;
      if (isMistake(p, r.title)) e.top_mistakes.push({ title: r.title, repeats: num(p.repeats) || 1 });
    }
    by.set(p.skill, e);
  }
  for (const e of by.values()) e.top_mistakes = e.top_mistakes.sort((a, b) => b.repeats - a.repeats).slice(0, 3);
  const repeatFindings = s.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM review_findings f JOIN tasks t ON t.id = f.task_id WHERE f.project_id = ? AND f.repeat_of IS NOT NULL AND t.assigned_agent = ?",
    projectId,
    agent,
  )?.n ?? 0;
  return { skills: [...by.values()], repeat_findings: repeatFindings };
}

/** Everything the Learning panel shows for a project. */
export function learningSummary(s: Studio, projectId: string) {
  const served = s.db.get<any>("SELECT COUNT(*) n, SUM(useful = 0) bad, SUM(useful = 1) good FROM lesson_serves WHERE project_id = ?", projectId);
  const recent = s.db
    .all<any>("SELECT id, title, category, properties, updated_at FROM memories WHERE project_id = ? AND path LIKE 'Skills/%' AND archived = 0 ORDER BY updated_at DESC LIMIT 12", projectId)
    .map((r) => {
      const p = JSON.parse(r.properties || "{}");
      return { id: r.id, title: r.title, kind: r.category, skill: p.skill, source: p.source, repeats: num(p.repeats) || 1, mistake: r.category === "lesson" && isMistake(p, r.title), updated_at: r.updated_at };
    });
  return {
    skills: skillIndex(s, projectId),
    served: { total: Number(served?.n ?? 0), not_useful: Number(served?.bad ?? 0), useful: Number(served?.good ?? 0) },
    agents: Object.fromEntries(AGENT_IDS.map((a) => [a, learnedFor(s, projectId, a)])),
    recent,
  };
}

/** An agent's own note for the journal (a correction it was given, a reusable code piece...). */
export function agentNote(s: Studio, projectId: string, input: { skill?: string; title: string; text: string; kind?: LessonKind; task_id?: string; mistake?: boolean }, agent: AgentId) {
  if (!input.title?.trim() || !input.text?.trim()) throw invalid("A journal entry needs a title and text");
  let task: any = null;
  if (input.task_id) {
    task = s.db.get<any>("SELECT id, title, description, skill_area FROM tasks WHERE id = ? AND project_id = ?", input.task_id, projectId);
    if (!task) throw notFound("Task");
  }
  const skill = input.skill ? cleanSkill(input.skill) : task ? skillOf(task) : inferSkill(`${input.title} ${input.text}`);
  const r = recordLesson(s, projectId, { skill, title: input.title, text: input.text, kind: input.kind ?? "lesson", source: "agent_note", polarity: input.mistake && input.kind !== "example" ? "avoid" : "do", mistake: input.mistake && input.kind !== "example", task_id: input.task_id ?? null, agent });
  if (!r) throw invalid("That entry is empty");
  return { ...r, skill };
}

/** One skill's journal, best first. */
export function journal(s: Studio, projectId: string, skill: string, limit = 30) {
  return s.db
    .all<any>("SELECT id, title, content, category, verification, properties, updated_at FROM memories WHERE project_id = ? AND path = ? AND archived = 0 AND locked = 0", projectId, journalPath(cleanSkill(skill)))
    .map((r) => ({ ...r, properties: JSON.parse(r.properties || "{}") }))
    .sort((a, b) => num(b.properties.repeats) - num(a.properties.repeats) || b.updated_at.localeCompare(a.updated_at))
    .slice(0, limit)
    .map((r) => ({ id: r.id, kind: r.category, title: r.title, text: r.content.slice(0, 600), repeats: num(r.properties.repeats) || 1, mistake: r.category === "lesson" && isMistake(r.properties, r.title), severity: r.properties.severity, source: r.properties.source, verification: r.verification }));
}

function firstLine(text: string) {
  const line = text.trim().split(/\n|(?<=[.!?])\s/)[0] ?? text;
  return line.length > 120 ? line.slice(0, 117) + "…" : line;
}

/** Learning never breaks the action it learns from. */
function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    console.error("[core] learning:", e);
    return null;
  }
}
