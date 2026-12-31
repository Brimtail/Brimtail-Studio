// Version numbers and scores per model,
// the pause notice on refused calls, and notes that kept saying "in review" after the review.
import { afterEach, beforeEach, expect, it } from "vitest";
import { getProject, updateProject } from "../src/domains/projects.js";
import { setPaused } from "../src/domains/pause.js";
import { createCanvas, getCanvas } from "../src/domains/vault.js";
import { getTask } from "../src/domains/tasks.js";
import { listMemories } from "../src/domains/memories.js";
import * as team from "../src/domains/team.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let seed: ReturnType<typeof seedTwoProjects>;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => {
  env = makeStudio();
  seed = seedTwoProjects(env.s);
});
afterEach(() => env.cleanup());

const models = ["Chair", "Mirror", "Table", "Cabinet", "Shelf", "Curtains", "Pillows"];
function roomModels() {
  const t = call(env.s, seed.aCodex, "task_create", { title: "Room models", assigned_agent: "codex", skill_area: "3d_modeling", acceptance_criteria: ["seven models"] });
  call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
  const art = call(env.s, seed.aCodex, "artifact_share", { title: "Model", kind: "document", filename: "a.md", content: "x" });
  const ask = (title: string, replaces = "none") => call(env.s, seed.aCodex, "concept_request_approval", { title, artifact_ids: [art.id], task_id: t.id, replaces });
  return { t, ask, asked: models.map((m) => ask(`${m} — Demo Set room model`)) };
}

it("only another try at the same model gets a new version number", () => {
  const { ask, asked } = roomModels();
  expect(asked.map((d) => d.title)).toEqual(models.map((m) => `Approve the look: ${m} — Demo Set room model`));
  expect(ask("Table — revised room model").title).toBe("Approve the look: Table — revised room model (version 2)");
  expect(ask("Table — third try").title).toMatch(/\(version 3\)$/);
  expect(ask("A calmer chair", asked[0].id).title).toMatch(/\(version 2\)$/); // it says it replaces it
  expect(team.sameLook("Demo Set — Chair", "Demo Set — Mirror")).toBe(false);
  expect(team.sameLook("Folding garden chair — Blender model", "Round wall mirror — Blender model")).toBe(false);
});

it("sending four of seven models back isn't four faults and a repeated mistake", async () => {
  const { t, ask, asked } = roomModels();
  call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "Seven models", what_worked: "all" });
  await wait(5);
  asked.forEach((d, i) => team.answerDecision(env.s, seed.A.id, d.id, [0, 2, 3, 4].includes(i) ? { answer: "Try again", notes: `Too bright. Calmer colors for the ${models[i]}.` } : { answer: "Looks good" }));
  const review = call(env.s, seed.aClaude, "agent_submit_review", {
    task_id: t.id, verdict: "changes_requested", notes: "From the user's answers",
    findings: [
      ...[0, 2, 3, 4].map((i) => ({ severity: "blocking", title: `${models[i]}: user answered Try again (${asked[i].id})`, details: "Too bright. Calmer colors." })),
      { severity: "minor", title: "Redo the group picture" },
    ],
  });
  expect(review.repeat_mistakes).toBeUndefined();
  const bright = listMemories(env.s, seed.A.id, {}).filter((m) => /bright/.test(m.title));
  expect(bright.map((m) => m.properties?.repeats)).toEqual(["1"]);
  // The same complaint after it handed the work in again is a repeat.
  await wait(5);
  const again = ask("Table — revised room model");
  await wait(5);
  team.answerDecision(env.s, seed.A.id, again.id, { answer: "Try again", notes: "Too bright. Calmer colors for the Table." });
  expect(listMemories(env.s, seed.A.id, {}).find((m) => /bright/.test(m.title))?.properties?.repeats).toBe("2");
  call(env.s, seed.aCodex, "task_update", { task_id: t.id, acceptance_criteria: [{ text: "x", done: true }] });
  call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "Fixed", what_worked: "all" });
  env.s.db.run("UPDATE review_findings SET status = 'fixed' WHERE task_id = ?", t.id);
  call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "Fixed" });
  const card = team.scoreTask(env.s, getTask(env.s, seed.A.id, t.id))!;
  expect(card).toMatchObject({ score: 88, review_rounds: 0, repeat_mistakes: 0, findings: { blocking: 0, minor: 1 } });
  expect(card.breakdown.map((b) => b.reason)).toEqual(["1 minor finding(s)", "4 of 7 look(s) needed changes"]);
});

it("a real fault still costs the full amount, also in a task with looks", () => {
  const { t, asked } = roomModels();
  team.answerDecision(env.s, seed.A.id, asked[0].id, { answer: "Try again", notes: "Browner" });
  call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "x", what_worked: "all" });
  call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "x", findings: [{ severity: "blocking", title: "The mirror has a hole in it" }] });
  call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "x", what_worked: "all" });
  team.answerDecision(env.s, seed.A.id, asked[1].id, { answer: "Looks good" });
  env.s.db.run("UPDATE tasks SET status = 'completed', completed_at = updated_at, acceptance_criteria = '[]' WHERE id = ?", t.id);
  expect(team.scoreTask(env.s, getTask(env.s, seed.A.id, t.id))).toMatchObject({ score: 77, review_rounds: 1 });
});

it("a refused call says you paused, just like an answered one", () => {
  const bad = () => call(env.s, seed.aCodex, "task_claim", { task_id: "tsk_nope" });
  expect(bad).not.toThrow(/paused/);
  setPaused(env.s, seed.A.id, true);
  expect(bad).toThrow(/not found[\s\S]*studio_notice: The user paused the studio/);
  expect(() => call(env.s, seed.bClaude, "task_claim", { task_id: "tsk_nope" })).not.toThrow(/paused/); // the other project isn't
});

it("notes written before the review are settled when the task is done", () => {
  const t = call(env.s, seed.aClaude, "task_create", { title: "README, board (v1)", assigned_agent: "claude", acceptance_criteria: ["x"] });
  const card = (id: string, text: string) => ({ id, kind: "note", text, x: 0, y: 0, w: 200, h: 90 });
  const board = createCanvas(env.s, seed.A.id, { title: "Plan", data: { cards: [card("a", "README, board (v1)\nClaude - in review"), card("b", "Other task\nCodex - in review"), card("c", "What is in review\nnothing")], links: [] } });
  updateProject(env.s, seed.A.id, { progress: "The game is built. README, board (v1) is in review. The shop is in review." });
  call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
  call(env.s, seed.aClaude, "task_update", { task_id: t.id, acceptance_criteria: [{ text: "x", done: true }] });
  call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "x", what_worked: "all" });
  call(env.s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "ok" });
  expect(getCanvas(env.s, seed.A.id, board.id).data.cards.map((c) => c.text)).toEqual(["README, board (v1)\nClaude - done", "Other task\nCodex - in review", "What is in review\nnothing"]);
  expect(getProject(env.s, seed.A.id).progress).toContain("The game is built. README, board (v1) is done. The shop is in review.");
});
