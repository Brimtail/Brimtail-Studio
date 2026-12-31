// The learning loop: skill journals filled from real events, lessons handed over at task claim,
// repeat mistakes flagged and scored, overviews for broad requests, skill cards that update.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mem from "../src/domains/memories.js";
import * as tasks from "../src/domains/tasks.js";
import * as team from "../src/domains/team.js";
import * as learn from "../src/domains/learning.js";
import { sendMessage } from "../src/domains/messages.js";
import { USER } from "../src/studio.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const journal = (pid: string, skill: string) => mem.listMemories(env.s, pid, {}).filter((m) => m.path === `Skills/${skill}`);

/** Codex does a task, Claude reviews it with the given findings (changes requested). */
function reviewedTask(seed: ReturnType<typeof seedTwoProjects>, title: string, findings: any[]) {
  const t = call(env.s, seed.aCodex, "task_create", { title, assigned_agent: "codex", acceptance_criteria: ["done"] });
  const claimed = call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
  const given = [...claimed.lessons.checklist, ...claimed.lessons.examples];
  // Lessons it was handed have to be rated first.
  if (given.length) expectCode(() => call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready" }), "conflict");
  call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready", lessons: given.map((l: any) => ({ lesson_id: l.id, helped: true })) });
  const review = call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "see findings", findings });
  return { t, claimed, review };
}

describe("every task gets a skill", () => {
  it("works it out from the text, with general as the fallback", () => {
    expect(learn.inferSkill("Fire slash VFX with glowing particles")).toBe("vfx");
    expect(learn.inferSkill("Rig the dragon: bones and weight painting")).toBe("rigging");
    expect(learn.inferSkill("Walk cycle and idle animation for the knight")).toBe("animation");
    expect(learn.inferSkill("Say hello")).toBe("general");
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Sword slash particles", acceptance_criteria: ["x"] });
    expect(t.skill_area).toBe("vfx");
    // A skill given by the plan wins.
    const u = call(env.s, seed.aCodex, "task_create", { title: "Sword slash particles", skill_area: "animation", acceptance_criteria: ["x"] });
    expect(u.skill_area).toBe("animation");
  });
});

describe("review findings feed the journal, and repeats are flagged", () => {
  it("hands the lesson over on the next task in that skill and flags the repeat", () => {
    const seed = seedTwoProjects(env.s);
    const first = reviewedTask(seed, "Fire slash VFX", [{ severity: "major", title: "Slash particles are far too big", proposed_fix: "Scale to 0.3" }]);
    expect(first.claimed.lessons.checklist).toEqual([]); // nothing learned yet
    const [lesson] = journal(seed.A.id, "vfx");
    expect(lesson).toMatchObject({ category: "lesson", verification: "unverified" });
    expect(lesson.properties).toMatchObject({ skill: "vfx", source: "review", severity: "major", repeats: "1", agent: "codex" });

    // The next VFX task comes with that lesson.
    const second = reviewedTask(seed, "Ice slash VFX", [{ severity: "major", title: "Slash particles are far too big" }, { severity: "nit", title: "Typo in name" }]);
    expect(second.claimed.lessons.skill).toBe("vfx");
    expect(second.claimed.lessons.checklist.map((l: any) => l.title)).toContain("Slash particles are far too big");
    // ...and the same mistake again is flagged as a repeat the agent was warned about.
    expect(second.review.repeat_mistakes).toHaveLength(1);
    expect(second.review.repeat_mistakes[0]).toMatchObject({ lesson_id: lesson.id, repeats: 2, warned: true });
    const f = team.listFindings(env.s, seed.A.id, second.t.id).find((x) => x.title.startsWith("Slash"))!;
    expect(f.repeat_of).toBe(lesson.id);
    const after = mem.getMemory(env.s, seed.A.id, lesson.id);
    expect(after.properties).toMatchObject({ repeats: "2", ignored: "1" });
    expect(journal(seed.A.id, "vfx")).toHaveLength(1); // no duplicate, and the nit isn't a lesson
    // The author is told.
    const inbox = call(env.s, seed.aCodex, "agent_read_inbox", {}).messages;
    expect(inbox.some((m: any) => /Repeat mistake \(seen 2 times, and it was in your checklist/.test(m.body))).toBe(true);
  });

  it("a repeated mistake costs score and shows in the track record", () => {
    const seed = seedTwoProjects(env.s);
    reviewedTask(seed, "Fire slash VFX", [{ severity: "minor", title: "Trail fades too slowly" }]);
    const { t } = reviewedTask(seed, "Ice slash VFX", [{ severity: "minor", title: "Trail fades too slowly" }]);
    call(env.s, seed.aCodex, "review_respond", { task_id: t.id, responses: team.listFindings(env.s, seed.A.id, t.id).map((f) => ({ finding_id: f.id, status: "fixed", response: "done" })) });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "fixed" });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "good" });
    const done = tasks.getTask(env.s, seed.A.id, t.id);
    if (done.status !== "completed") call(env.s, seed.aCodex, "task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "smaller trail", what_didnt: "nothing" });
    const card = team.scoreTask(env.s, tasks.getTask(env.s, seed.A.id, t.id))!;
    expect(card.repeat_mistakes).toBe(1);
    expect(card.breakdown.some((b) => /repeated mistake/.test(b.reason) && b.points === -5)).toBe(true);
    const rec = team.trackRecords(env.s).find((r) => r.agent_id === "codex" && r.skill_area === "vfx")!;
    expect(rec.repeat_mistakes).toBe(1);
  });
});

describe("completion, approved work and your feedback", () => {
  it("completing asks what worked and what didn't; approved work becomes an example", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Knight walk cycle animation", assigned_agent: "codex", acceptance_criteria: ["loops"], related_files: ["anims/walk.fbx"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready", criteria_open: [0] });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "smooth" });
    // Without the two answers it's refused.
    expectCode(() => call(env.s, seed.aCodex, "task_complete", { task_id: t.id, summary: "done", criteria_done: [0] }), "invalid");
    call(env.s, seed.aCodex, "task_complete", { task_id: t.id, summary: "Walk loops at 24 fps", criteria_done: [0], what_worked: "Blocking key poses first, then in-betweens", what_didnt: "Foot sliding until I locked the feet with IK" });
    const j = journal(seed.A.id, "animation");
    expect(j.map((m) => m.title).sort()).toEqual(["Approved: Knight walk cycle animation", "Foot sliding until I locked the feet with IK", "Worked: Blocking key poses first, then in-betweens"].sort());
    const ex = j.find((m) => m.category === "example")!;
    expect(ex.content).toMatch(/What was done: Walk loops at 24 fps/);
    expect(ex.properties).toMatchObject({ source: "approved_work", files: "anims/walk.fbx" });
    expect(ex.verification).toBe("confirmed");
    // The next animation task gets the example and the lesson.
    const u = call(env.s, seed.aClaude, "task_create", { title: "Knight run cycle animation", assigned_agent: "claude", acceptance_criteria: ["loops"] });
    const claimed = call(env.s, seed.aClaude, "task_claim", { task_id: u.id });
    expect(claimed.lessons.examples[0]).toMatchObject({ title: "Approved: Knight walk cycle animation", files: ["anims/walk.fbx"] });
    expect(claimed.lessons.checklist.some((l: any) => /Foot sliding/.test(l.title))).toBe(true);
    // Within about 600 tokens.
    expect(JSON.stringify(claimed.lessons).length).toBeLessThan(3600);
  });

  it("a task where nothing went wrong is recorded as a clean run, not a 'nothing' lesson", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Write the readme", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "n/a", what_didnt: "nothing" });
    expect(journal(seed.A.id, "documentation").map((m) => m.title)).toEqual(["Clean run: Write the readme"]);
  });

  it("your review notes, Try-again notes and chat corrections are confirmed feedback", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Sword model in Blender", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    tasks.recordReview(env.s, seed.A.id, t.id, { verdict: "changes_requested", notes: "The blade is too thick. Make it thinner." }, USER);
    // You correct it in chat while it works.
    sendMessage(env.s, seed.A.id, { recipient: "codex", body: "Don't use a smooth shader on the hilt, keep it flat" });
    learn.learnFromChat(env.s, seed.A.id, "Don't use a smooth shader on the hilt, keep it flat", "codex");
    learn.learnFromChat(env.s, seed.A.id, "Looks great so far, thanks", "codex"); // not a correction
    const j = journal(seed.A.id, "3d_modeling");
    expect(j.map((m) => m.title).sort()).toEqual(["Don't use a smooth shader on the hilt, keep it flat", "The blade is too thick."]);
    for (const m of j) expect(m).toMatchObject({ verification: "confirmed" });
    expect(j.every((m) => m.properties!.severity === "user")).toBe(true);
    // Try again with notes on a help request.
    const d = team.createDecision(env.s, seed.A.id, { kind: "needs_input", title: "Needs your input", question: "?", ref_type: "task", ref_id: t.id }, { actor: "codex", sessionId: null });
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "Try again", notes: "Use a bevel on the blade edge" });
    expect(journal(seed.A.id, "3d_modeling").some((m) => m.title === "Use a bevel on the blade edge" && m.properties!.source === "user_feedback")).toBe(true);
  });
});

describe("serving and feedback", () => {
  it("a lesson marked not useful drops below the others", () => {
    const seed = seedTwoProjects(env.s);
    learn.recordLesson(env.s, seed.A.id, { skill: "vfx", title: "Keep sparks short-lived", text: "Under 0.4s", source: "review", severity: "minor" });
    learn.recordLesson(env.s, seed.A.id, { skill: "vfx", title: "Use additive blending for glow", text: "Not alpha", source: "review", severity: "minor" });
    const t1 = call(env.s, seed.aCodex, "task_create", { title: "Spark VFX", assigned_agent: "codex", acceptance_criteria: ["x"] });
    const first = call(env.s, seed.aCodex, "task_claim", { task_id: t1.id }).lessons.checklist;
    expect(first).toHaveLength(2);
    const top = first[0];
    call(env.s, seed.aCodex, "lesson_feedback", { task_id: t1.id, lesson_id: top.id, useful: false });
    // Only for lessons it was actually handed.
    expectCode(() => call(env.s, seed.aClaude, "lesson_feedback", { task_id: t1.id, lesson_id: top.id, useful: false }), "not_found");
    const t2 = call(env.s, seed.aCodex, "task_create", { title: "Spark VFX two", assigned_agent: "codex", acceptance_criteria: ["x"] });
    const next = call(env.s, seed.aCodex, "task_claim", { task_id: t2.id }).lessons.checklist;
    expect(next[next.length - 1].id).toBe(top.id);
  });

  it("agents add their own notes and read journals; nothing crosses projects", () => {
    const seed = seedTwoProjects(env.s);
    const r = call(env.s, seed.aCodex, "lesson_record", { title: "Reusable bevel script", text: "```python\nbpy.ops.object.modifier_add(type='BEVEL')\n```", kind: "example", skill: "3d_modeling" });
    expect(r).toMatchObject({ repeat: false, skill: "3d_modeling" });
    const again = call(env.s, seed.aClaude, "lesson_record", { title: "Reusable bevel script", text: "same", kind: "example", skill: "3d_modeling" });
    expect(again).toMatchObject({ repeat: true, repeats: 2, memory_id: r.memory_id });
    expect(call(env.s, seed.aCodex, "skill_journal", { skill: "3d_modeling" }).entries[0]).toMatchObject({ title: "Reusable bevel script", repeats: 2 });
    expect(call(env.s, seed.aCodex, "skill_journal", {}).skills).toEqual([{ skill: "3d_modeling", lessons: 0, examples: 1, repeats: 0 }]);
    // Project B sees none of it.
    expect(call(env.s, seed.bClaude, "skill_journal", { skill: "3d_modeling" }).entries).toEqual([]);
    const tb = call(env.s, seed.bClaude, "task_create", { title: "Model a bevelled sword in Blender", assigned_agent: "claude", acceptance_criteria: ["x"] });
    const lessons = call(env.s, seed.bClaude, "task_claim", { task_id: tb.id }).lessons;
    expect([...lessons.checklist, ...lessons.examples]).toEqual([]);
  });
});

describe("broad requests and skill cards", () => {
  it("a new request from you comes with an overview; skill cards show what was learned", () => {
    const seed = seedTwoProjects(env.s);
    learn.recordLesson(env.s, seed.A.id, { skill: "planning", title: "Build one playable slice before mass content", text: "The first plan made 40 assets first.", source: "plan_feedback", severity: "major" });
    learn.recordLesson(env.s, seed.A.id, { skill: "vfx", title: "Slash too big", text: "x", source: "review", agent: "codex" });
    mem.createMemory(env.s, seed.A.id, { title: "Sword game art style", content: "Low poly, bright colours, sword fighting", category: "preference" });
    sendMessage(env.s, seed.A.id, { recipient: "codex", body: "Make a sword fighting game with fire slash VFX and attack animations" });
    const r = call(env.s, seed.aCodex, "agent_read_inbox", {});
    expect(r.overview.likely_skills).toEqual(expect.arrayContaining(["vfx", "animation"]));
    expect(r.overview.planning_lessons.map((l: any) => l.title)).toContain("Build one playable slice before mass content");
    expect(r.overview.skill_index.map((x: any) => x.skill).sort()).toEqual(["planning", "vfx"]);
    expect(r.overview.closest_memories.map((m: any) => m.title)).toContain("Sword game art style");
    // Read once: no overview the second time (nothing new).
    expect(call(env.s, seed.aCodex, "agent_read_inbox", {}).overview).toBeUndefined();
    const caps = call(env.s, seed.aCodex, "agent_get_capabilities", { full: true });
    expect(caps.agents.codex.learned.skills).toEqual([{ skill: "vfx", lessons: 1, examples: 0, top_mistakes: [{ title: "Slash too big", repeats: 1 }] }]);
    // Plan feedback goes into the planning journal.
    learn.learnFromPlanResponse(env.s, seed.A.id, "request_changes", "Split modelling and animation between you.", "claude");
    expect(journal(seed.A.id, "planning").map((m) => m.title)).toContain("Split modelling and animation between you.");
  });
});
