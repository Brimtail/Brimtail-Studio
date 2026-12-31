import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { answerDecision } from "../src/domains/team.js";
import { updateProject } from "../src/domains/projects.js";
import { learnFromChat } from "../src/domains/learning.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let x: ReturnType<typeof seedTwoProjects>;
let root: string;
beforeEach(() => {
  env = makeStudio();
  x = seedTwoProjects(env.s);
  root = path.join(env.dir, "proj");
  fs.mkdirSync(root);
  updateProject(env.s, x.A.id, { root_path: root } as any);
});
afterEach(() => env.cleanup());

const lessons = () => env.s.db.all<any>("SELECT title FROM memories WHERE project_id = ? AND category = 'lesson'", x.A.id).map((r) => r.title);
const served = (id: string) => env.s.db.all<any>("SELECT memory_id FROM lesson_serves WHERE task_id = ?", id).map((l) => ({ lesson_id: l.memory_id, helped: false }));
const ready = (id: string) => env.s.db.all<any>("SELECT 1 FROM messages WHERE kind = 'task_assignment' AND body LIKE '%is ready%' AND json_extract(metadata, '$.task_id') = ?", id).length;

/** Concept task (finished while the user is still being asked) and the styling that depends on it. */
function look(opts: { name?: boolean } = {}) {
  const concept = call(env.s, x.aCodex, "task_create", { title: "Make two looks", assigned_agent: "codex", acceptance_criteria: ["asked"] });
  const style = call(env.s, x.aCodex, "task_create", { title: "Style the page", assigned_agent: "codex", acceptance_criteria: ["styled"], depends_on: [concept.id] });
  const logic = call(env.s, x.aClaude, "task_create", { title: "Build the logic", assigned_agent: "claude", acceptance_criteria: ["works"] });
  call(env.s, x.aCodex, "task_claim", { task_id: concept.id });
  const ask = () => {
    const art = call(env.s, x.aCodex, "artifact_share", { title: "Look", kind: "document", filename: "look.txt", content: "a" });
    return call(env.s, x.aCodex, "concept_request_approval", { title: "Pick one", artifact_ids: [art.id], choices: ["A", "B"], ...(opts.name === false ? {} : { task_id: concept.id }) });
  };
  const d = ask();
  call(env.s, x.aCodex, "task_complete", { task_id: concept.id, summary: "asked", criteria_done: [0], what_worked: "asked early", what_didnt: "nothing" });
  return { concept, style, logic, d, ask };
}

it.each([true, false])("holds work that needs the look until the user picks (task named: %s)", (name) => {
  const { style, logic, d } = look({ name });
  expect(ready(style.id)).toBe(0);
  expect(expectCode(() => call(env.s, x.aCodex, "task_claim", { task_id: style.id }), "conflict").message).toContain("Your decisions");
  const q = call(env.s, x.aCodex, "task_get_queue", {});
  expect((q.tasks ?? q).find((t: any) => t.id === style.id).ready).toBe(false);
  call(env.s, x.aClaude, "task_claim", { task_id: logic.id }); // independent work carries on
  answerDecision(env.s, x.A.id, d.id, { answer: "B" });
  expect(ready(style.id)).toBe(1);
  expect(call(env.s, x.aCodex, "task_claim", { task_id: style.id })).toBeTruthy();
});

it("keeps holding after Try again, until a new look is approved", () => {
  const { style, d, ask } = look({ name: false });
  answerDecision(env.s, x.A.id, d.id, { answer: "Try again", notes: "bigger text" });
  expect(ready(style.id)).toBe(0);
  expectCode(() => call(env.s, x.aCodex, "task_claim", { task_id: style.id }), "conflict");
  const again = ask();
  expectCode(() => call(env.s, x.aCodex, "task_claim", { task_id: style.id }), "conflict");
  answerDecision(env.s, x.A.id, again.id, { answer: "A" });
  expect(ready(style.id)).toBe(1);
  call(env.s, x.aCodex, "task_claim", { task_id: style.id });
});

it("a dismissed question holds nothing up", () => {
  const { style, d } = look();
  env.s.db.run("UPDATE decisions SET status = 'cancelled' WHERE id = ?", d.id);
  call(env.s, x.aCodex, "task_claim", { task_id: style.id });
});

function extra(file: string | null) {
  const t = call(env.s, x.aClaude, "task_create", { title: "Rename the heading", assigned_agent: "claude", acceptance_criteria: ["renamed"] });
  call(env.s, x.aClaude, "task_claim", { task_id: t.id });
  if (file) {
    call(env.s, x.aClaude, "file_lock_acquire", { path: file });
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "new");
  }
  const given = served(t.id);
  return () => call(env.s, x.aClaude, "task_complete", { task_id: t.id, summary: "renamed", criteria_done: [0], what_worked: "quick", what_didnt: "nothing", lessons: given });
}
const managed = (agents = { claude: true, codex: true }) => updateProject(env.s, x.A.id, { settings: { managed: { enabled: true, agents } } } as any);

it("an extra task that changed a file needs a review", () => {
  managed();
  expect(expectCode(extra("index.html"), "conflict").message).toContain("index.html");
});
it("no review needed: nothing changed, only temporary files, or no second agent", () => {
  managed();
  extra(null)();
  extra(".brimtail-temp/a.txt")();
  managed({ claude: true, codex: false });
  extra("index.html")();
});

it("talking about the emergency stop is not a correction; a real one still is", () => {
  extra(null);
  learnFromChat(env.s, x.A.id, "Please carry on, that was only a drill of the emergency stop", null);
  expect(lessons()).toEqual([]);
  learnFromChat(env.s, x.A.id, "stop using blue, make it green", null);
  expect(lessons()).toHaveLength(1);
});

it("saves each problem as its own lesson and skips 'no further error'", () => {
  const run = (what_didnt: string) => {
    const t = call(env.s, x.aClaude, "task_create", { title: "Work", assigned_agent: "claude", acceptance_criteria: ["ok"] });
    call(env.s, x.aClaude, "task_claim", { task_id: t.id });
    call(env.s, x.aClaude, "task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "steady", what_didnt, lessons: served(t.id) });
  };
  run("No further startup error. Visual checks depend on the design choice.");
  expect(lessons().some((l) => /No further/.test(l))).toBe(false);
  run("- The browser was slow to open.\n- node --test tests/ takes the folder as a file; name the file.");
  expect(lessons()).toEqual(expect.arrayContaining([expect.stringMatching(/^The browser was slow/), expect.stringMatching(/^node --test tests\//)]));
});
