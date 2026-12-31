// What the chat says when work waits for an agent, on a handoff, and on work both agents did.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_RULE_SETS, RULE_UPGRADES } from "../src/ruleDefaults.js";
import { updateProject } from "../src/domains/projects.js";
import { recordAutoUsage, recordUsage } from "../src/domains/usage.js";
import { ManagedCoordinator, updateManagedSettings, type RunOutcome } from "../src/managed.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

const HOUR = 3_600_000;
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
let env: ReturnType<typeof makeStudio>;
let x: ReturnType<typeof seedTwoProjects>;
let c: ManagedCoordinator;
beforeEach(() => {
  env = makeStudio();
  x = seedTwoProjects(env.s);
  const root = path.join(env.dir, "proj");
  fs.mkdirSync(root);
  updateProject(env.s, x.A.id, { root_path: root } as any);
  updateManagedSettings(env.s, x.A.id, { enabled: true, agents: { claude: true, codex: true } });
  c = coordinator();
});
const coordinator = () => new ManagedCoordinator(env.s, async () => ({}) as RunOutcome, { debounceMs: 60_000, isInstalled: () => true, readCodexUsage: async () => null, stallIdleMs: 60_000 });
afterEach(() => {
  c.dispose();
  env.cleanup();
});

const messages = (where: string) => env.s.db.all<any>(`SELECT * FROM messages WHERE ${where} ORDER BY rowid`);
const waiting = () => messages("json_extract(metadata, '$.waiting_for') IS NOT NULL");
const nudges = () => messages("json_extract(metadata, '$.stall_nudge') = 1");
const codexOut = (ms: number) => recordUsage(env.s, { agent_id: "codex", source: "adapter", percent_remaining: 0, weekly_percent_remaining: 84, reset_at: inMs(ms), weekly_reset_at: inMs(100 * HOUR), limit_reached: true });
const codexBack = () => recordAutoUsage(env.s, { agent_id: "codex", percent_remaining: 100, weekly_percent_remaining: 84, reset_at: inMs(5 * HOUR), weekly_reset_at: inMs(100 * HOUR), limit_reached: false });
const task = (title: string) => {
  const t = call(env.s, x.aClaude, "task_create", { title, assigned_agent: "claude", acceptance_criteria: ["works"] });
  call(env.s, x.aClaude, "task_claim", { task_id: t.id });
  return t.id as string;
};
const rate = (id: string) => env.s.db.all<any>("SELECT memory_id FROM lesson_serves WHERE task_id = ?", id).map((l) => ({ lesson_id: l.memory_id, helped: false }));
const ask = (id: string, more: object = {}) => call(env.s, x.aClaude, "agent_request_review", { task_id: id, summary: "done", what_worked: "small steps", what_didnt: "nothing", lessons: rate(id), ...more });

describe("work waiting for an agent that is out of usage", () => {
  it("is said once, with the reset time, and the reminder afterwards doesn't sound like it was stuck", () => {
    const id = task("Export");
    codexOut(4 * HOUR);
    ask(id);
    for (let i = 0; i < 3; i++) c.checkStalls();
    c.checkStalls(Date.now() + HOUR);
    expect(waiting()).toHaveLength(1);
    const when = new Date(Date.now() + 4 * HOUR).toLocaleString(undefined, { weekday: "short" });
    expect(waiting()[0]).toMatchObject({ sender: "system", recipient: "user" });
    expect(waiting()[0].body).toMatch(/^Codex is out of usage until .*\d:\d\d.*\. Waiting for it: "Export" \(review\)\.$/);
    expect(waiting()[0].body).toContain(when);
    expect(nudges()).toHaveLength(0);

    codexBack();
    c.checkStalls(Date.now() + 10 * 60_000);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0].body).toContain("It waited while you were out of usage");
    expect(nudges()[0].body).not.toContain("Nothing has happened");
  });

  it.each([["had no reset time", null], ["ended before its reset time", 4 * HOUR]])("a new outage is said again when the last one %s, once each", (_name, first) => {
    const reset_at = first ? inMs(first) : null;
    call(env.s, x.aClaude, "task_create", { title: "Export", assigned_agent: "codex", acceptance_criteria: ["works"] });
    const check = () => [1, 2, 3].forEach(() => c.checkStalls());
    recordUsage(env.s, { agent_id: "codex", source: "adapter", limit_reached: true, reset_at });
    check();
    // A second reading in the same outage is not a new one.
    recordUsage(env.s, { agent_id: "codex", source: "adapter", limit_reached: true, reset_at });
    check();
    expect(waiting()).toHaveLength(1);
    codexBack();
    check();
    expect(waiting()).toHaveLength(1);
    codexOut(3 * HOUR);
    check();
    expect(waiting()).toHaveLength(2);
    expect(waiting()[1].body).toMatch(/^Codex is out of usage until .*Waiting for it: "Export"\.$/);
  });

  it("a reminder from before the outage doesn't make the one after it sound stuck", () => {
    ask(task("Export"));
    c.checkStalls(Date.now() + 10 * 60_000);
    expect(nudges().map((m) => m.body)).toEqual([expect.stringContaining("Nothing has happened")]);
    codexOut(HOUR);
    c.checkStalls();
    codexBack();
    c.checkStalls(Date.now() + 70 * 60_000);
    expect(nudges()).toHaveLength(2);
    expect(nudges()[1].body).toContain("It waited while you were out of usage");
    expect(nudges()[1].body).not.toContain("Nothing has happened");
  });

  it.each([["a new reading", true], ["only its reset time passing", false]])("after an outage ended by %s, only the first reminder says so", (_name, reading) => {
    ask(task("Export"));
    codexOut(HOUR);
    if (reading) codexBack();
    // The outage was a while ago; the task was sent for review just before it.
    env.s.db.run("UPDATE usage_snapshots SET created_at = ?, reset_at = ?", inMs(-2 * HOUR), inMs(-HOUR));
    env.s.db.run("UPDATE task_events SET created_at = ?", inMs(-3 * HOUR));
    c.checkStalls(Date.now() + 10 * 60_000);
    c.checkStalls(Date.now() + 45 * 60_000);
    expect(nudges().map((m) => m.body)).toEqual([expect.stringContaining("Your usage is back"), expect.stringContaining("Nothing has happened")]);
  });

  it("a second task that comes to wait is said on its own", () => {
    codexOut(4 * HOUR);
    ask(task("Export"));
    c.checkStalls();
    ask(task("Import"));
    c.checkStalls();
    c.checkStalls();
    expect(waiting().map((m) => m.body.split("Waiting for it: ")[1])).toEqual(['"Export" (review).', '"Import" (review).']);
  });

  it("a review the user does instead isn't also said to wait for the agent", () => {
    codexOut(20 * HOUR);
    ask(task("Export"));
    c.checkStalls();
    expect(waiting()).toHaveLength(0);
  });
});

it("a review reminder is a review request, not a task assignment from system", () => {
  codexOut(HOUR);
  codexBack(); // an outage that ended before the review was asked for has nothing to do with it
  env.s.db.run("UPDATE usage_snapshots SET created_at = ?", inMs(-HOUR));
  ask(task("Export"));
  const reasons: string[] = [];
  const wake = c.wake.bind(c);
  c.wake = (p, a, why, ...rest) => (reasons.push(why), wake(p, a, why, ...rest));
  c.start();
  c.checkStalls(Date.now() + 10 * 60_000);
  expect(nudges()).toHaveLength(1);
  expect(nudges()[0]).toMatchObject({ kind: "review_request", recipient: "codex" });
  expect(nudges()[0].body).toContain("Nothing has happened");
  expect(reasons).toContain("a review reminder arrived from Brimtail");
});

it.each([
  ["Codex takes the tests.", "from claude: Codex takes the tests. Review it"],
  ["Codex takes the tests", "from claude: Codex takes the tests. Review it"],
  ["Low on usage... ", "from claude: Low on usage. Review it"],
  ["Can you finish it?", "from claude: Can you finish it? Review it"],
])("the handoff line has one dot after the reason: %s", (reason, line) => {
  call(env.s, x.aClaude, "handoff_create", { task_id: task("Export"), reason, completed_work: "half", unfinished_work: "half", next_steps: ["go on"] });
  expect(messages("kind = 'handoff_request'")[0].body).toContain(line);
});

it("shared work: the request says what the agent said it checked and claims no more", () => {
  const t = call(env.s, x.aCodex, "task_create", { title: "Colors", assigned_agent: "codex", acceptance_criteria: ["works"] });
  call(env.s, x.aCodex, "task_claim", { task_id: t.id });
  call(env.s, x.aCodex, "file_lock_acquire", { path: "src/colors.js" });
  codexOut(HOUR);
  call(env.s, x.aClaude, "task_claim", { task_id: t.id });
  codexBack();
  ask(t.id, { checked_whole: "only the buttons" });
  const body = messages("kind = 'review_request'").at(-1).body;
  expect(body).toContain("Claude says it checked: only the buttons");
  expect(body).not.toMatch(/checked all of it|says it's right/);
  expect(body).toContain("two yeses pass it");
  expect(env.s.db.get<any>("SELECT status FROM tasks WHERE id = ?", t.id).status).toBe("under_review"); // one yes isn't enough
  call(env.s, x.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "checked every part" });
  expect(env.s.db.get<any>("SELECT status FROM tasks WHERE id = ?", t.id).status).toBe("completed");
});

it("reviewers reuse a full test run newer than the last edit, also in rule sets made before", () => {
  const work = DEFAULT_RULE_SETS.find((r) => r.id === "rs_base")!.sections.find((r) => r.key === "work")!.body;
  const added = " A recorded full test run newer than the last edit still counts, whoever ran it: don't run the full suite again, run only the tests that matter for this change.";
  expect(work).toContain(added);
  const before = crypto.createHash("sha1").update(work.replace(added, "")).digest("hex");
  expect(RULE_UPGRADES.find((u) => u.id === "2026-12-30-review-tests")?.replaces).toEqual([before]);
});
