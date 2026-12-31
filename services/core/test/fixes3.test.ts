// Working with one agent, part two: fresh starts after an approval, tokens of stopped
// runs, folders left after an undo, first-pass rate, lessons on every task, the bell.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeRunUsage } from "../src/cliIntrospect.js";
import { analytics } from "../src/domains/analytics.js";
import { learnedFor } from "../src/domains/learning.js";
import { updateProject } from "../src/domains/projects.js";
import { shouldStartFresh } from "../src/domains/resume.js";
import { createSnapshot, restoreSnapshot } from "../src/domains/snapshots.js";
import { cancelTask, createTask, getTask } from "../src/domains/tasks.js";
import * as team from "../src/domains/team.js";
import { updateManagedSettings } from "../src/managed.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const solo = (pid: string) => {
  const root = fs.mkdtempSync(path.join(env.dir, "f-"));
  updateProject(env.s, pid, { root_path: root });
  updateManagedSettings(env.s, pid, { enabled: true, agents: { claude: false, codex: true } });
  return root;
};
const lessons = (pid: string) => env.s.db.all<any>("SELECT title, content, category FROM memories WHERE project_id = ? AND path LIKE 'Skills/%'", pid);
/** Codex's task, claimed and with its review asked for, ready for the user. */
const underReview = (seed: ReturnType<typeof seedTwoProjects>, title: string, extra: object = {}) => {
  const t = call(env.s, seed.aCodex, "task_create", { title, assigned_agent: "codex", acceptance_criteria: ["ok"] });
  call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
  call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "The coin spins and is gold", ...extra });
  return t;
};

describe("fresh conversation after someone else closes the task", () => {
  const inConversation = (seed: ReturnType<typeof seedTwoProjects>) => {
    const ses = env.s.db.get<any>("SELECT id FROM sessions WHERE project_id = ? AND agent_id = 'codex'", seed.A.id)!.id;
    env.s.db.run("UPDATE sessions SET cli_session = 'c1', cli_runs = 2, cli_tokens = 1000 WHERE id = ?", ses);
    env.s.db.run("INSERT INTO managed_runs (id, project_id, session_id, agent, reason, status, cli_session, started_at) VALUES ('r1', ?, ?, 'codex', 'x', 'succeeded', 'c1', ?)", seed.A.id, ses, new Date(Date.now() - 1000).toISOString());
    return ses;
  };
  it("your approval counts, unless the agent is busy with another task", () => {
    const seed = seedTwoProjects(env.s);
    solo(seed.A.id);
    const t = underReview(seed, "Coin");
    const ses = inConversation(seed);
    expect(shouldStartFresh(env.s, ses, "codex", seed.A.id).fresh).toBe(false);
    team.userReview(env.s, seed.A.id, t.id, { verdict: "approved", notes: "" });
    expect(shouldStartFresh(env.s, ses, "codex", seed.A.id)).toMatchObject({ fresh: true, why: "its task was closed" });
    const b = call(env.s, seed.aCodex, "task_create", { title: "Sound", assigned_agent: "codex", acceptance_criteria: ["ok"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: b.id });
    expect(shouldStartFresh(env.s, ses, "codex", seed.A.id).fresh).toBe(false);
  });
  it("so does cancelling it, but never a task of the other agent", () => {
    const seed = seedTwoProjects(env.s);
    const mine = createTask(env.s, seed.A.id, { title: "Mine", assigned_agent: "codex", acceptance_criteria: ["ok"] });
    const theirs = createTask(env.s, seed.A.id, { title: "Theirs", assigned_agent: "claude", acceptance_criteria: ["ok"] });
    const ses = inConversation(seed);
    cancelTask(env.s, seed.A.id, theirs.id, "x");
    expect(shouldStartFresh(env.s, ses, "codex", seed.A.id).fresh).toBe(false);
    cancelTask(env.s, seed.A.id, mine.id, "x");
    expect(shouldStartFresh(env.s, ses, "codex", seed.A.id).fresh).toBe(true);
  });
});

it("a stopped run's tokens come from its messages, each counted once", () => {
  const msg = (id: string, input: number, output: number) => JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: 10, cache_read_input_tokens: input, output_tokens: output } } });
  const stopped = [msg("m1", 100, 5), msg("m1", 100, 5), msg("m2", 200, 7)].join("\n");
  expect(claudeRunUsage(stopped)).toEqual({ tokensIn: 320, tokensCached: 300, tokensOut: 12, contextTokens: 210 });
  const ended = `${stopped}\n${JSON.stringify({ type: "result", usage: { input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 3 } })}`;
  expect(claudeRunUsage(ended)).toMatchObject({ tokensIn: 3, tokensCached: 2, tokensOut: 3 });
});

it("removing new files also removes the folders they leave empty, and no others", () => {
  const seed = seedTwoProjects(env.s);
  const root = solo(seed.A.id);
  fs.mkdirSync(path.join(root, "keep"));
  fs.writeFileSync(path.join(root, "keep", "a.txt"), "a");
  fs.mkdirSync(path.join(root, "was-empty"));
  const snap = createSnapshot(env.s, seed.A.id, { label: "before" } as any);
  fs.mkdirSync(path.join(root, "counter", "deep"), { recursive: true });
  fs.writeFileSync(path.join(root, "counter", "deep", "x.js"), "x");
  fs.writeFileSync(path.join(root, "keep", "b.txt"), "b");
  restoreSnapshot(env.s, seed.A.id, snap.id, { remove: ["counter/deep/x.js", "keep/b.txt"] });
  expect(fs.existsSync(path.join(root, "counter"))).toBe(false);
  expect(fs.readdirSync(path.join(root, "keep"))).toEqual(["a.txt"]);
  expect(fs.existsSync(path.join(root, "was-empty"))).toBe(true);
});

it("a task you sent back once isn't a first-pass approval", () => {
  const seed = seedTwoProjects(env.s);
  solo(seed.A.id);
  const rate = () => analytics(env.s, seed.A.id).agents.find((a) => a.agent === "codex")!.first_pass_review;
  const a = underReview(seed, "Coin");
  team.userReview(env.s, seed.A.id, a.id, { verdict: "approved", notes: "" });
  expect(rate()).toMatchObject({ value: 100, n: 1 });
  const b = underReview(seed, "Button");
  team.userReview(env.s, seed.A.id, b.id, { verdict: "changes_requested", notes: "Make it green" });
  call(env.s, seed.aCodex, "agent_request_review", { task_id: b.id, summary: "Green now" });
  team.userReview(env.s, seed.A.id, b.id, { verdict: "approved", notes: "" });
  expect(rate()).toMatchObject({ value: 50, n: 2 });
});

describe("lessons", () => {
  it("what the agent learned comes with the review request and is saved on approval, not before", () => {
    const seed = seedTwoProjects(env.s);
    solo(seed.A.id);
    const t = underReview(seed, "Coin", { what_worked: "Rotating the mesh around its own axis", what_didnt: "The first texture was too dark" });
    expect(lessons(seed.A.id)).toHaveLength(0);
    team.userReview(env.s, seed.A.id, t.id, { verdict: "approved", notes: "" });
    expect(getTask(env.s, seed.A.id, t.id).status).toBe("completed");
    const text = JSON.stringify(lessons(seed.A.id));
    expect(text).toContain("Rotating the mesh");
    expect(text).toContain("too dark");
  });
  it("an approval without them still leaves a lesson", () => {
    const seed = seedTwoProjects(env.s);
    solo(seed.A.id);
    const t = underReview(seed, "Coin");
    team.userReview(env.s, seed.A.id, t.id, { verdict: "approved", notes: "" });
    const l = lessons(seed.A.id).filter((x) => x.category === "lesson");
    expect(l).toHaveLength(1);
    expect(l[0].content).toContain("The coin spins and is gold");
  });
  it("only real mistakes count as what went wrong", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aCodex, "lesson_record", { title: "Keep game logic in its own module", text: "Node can test it then" });
    call(env.s, seed.aCodex, "lesson_record", { title: "Coins fell through the floor", text: "Anchor them first", mistake: true });
    const titles = learnedFor(env.s, seed.A.id, "codex").skills.flatMap((s) => s.top_mistakes.map((m) => m.title));
    expect(titles).toEqual(["Coins fell through the floor"]);
  });
});

it("the bell counts every unread notification, not just the ones in the list", () => {
  const seed = seedTwoProjects(env.s);
  env.s.markNotificationsRead("all");
  for (let i = 0; i < 130; i++) env.s.notify(seed.A.id, "task_completed", `n${i}`);
  expect(env.s.unreadNotifications()).toBe(130);
  env.s.markNotificationsRead("all");
  expect(env.s.unreadNotifications()).toBe(0);
});
