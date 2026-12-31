// Around usage limits: work both agents did, reviews while one is out of usage, files on tasks
// and handoffs, and starting again right after a usage reset.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { answerDecision, createDecision, listFindings, routeStuckReviews } from "../src/domains/team.js";
import { sendMessage } from "../src/domains/messages.js";
import { updateProject } from "../src/domains/projects.js";
import { getTask, taskFiles } from "../src/domains/tasks.js";
import { latestSnapshot, recordAutoUsage, recordUsage, usageStatus } from "../src/domains/usage.js";
import { parseResetFromText } from "../src/usageReaders.js";
import { refreshRulesFiles, writeRulesFiles } from "../src/rulesFile.js";
import { ManagedCoordinator, rulesForRun, updateManagedSettings, type RunOutcome, type Runner } from "../src/managed.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let x: ReturnType<typeof seedTwoProjects>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => {
  env = makeStudio();
  x = seedTwoProjects(env.s);
  const root = path.join(env.dir, "proj");
  fs.mkdirSync(root);
  updateProject(env.s, x.A.id, { root_path: root } as any);
  updateManagedSettings(env.s, x.A.id, { enabled: true, agents: { claude: true, codex: true } });
});
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});

const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const HOUR = 3_600_000;
const out = (reset_at: string | null, agent: "codex" | "claude" = "codex") => recordUsage(env.s, { agent_id: agent, source: "adapter", percent_remaining: 0, weekly_percent_remaining: 84, reset_at, weekly_reset_at: inMs(100 * HOUR), limit_reached: true });
const back = () => recordAutoUsage(env.s, { agent_id: "codex", percent_remaining: 100, weekly_percent_remaining: 84, reset_at: inMs(5 * HOUR), weekly_reset_at: inMs(100 * HOUR), limit_reached: false });
const openReviews = () => env.s.db.all<any>("SELECT id FROM decisions WHERE ref_type = 'task_review' AND status = 'open'");
const rate = (id: string) => env.s.db.all<any>("SELECT memory_id FROM lesson_serves WHERE task_id = ?", id).map((l) => ({ lesson_id: l.memory_id, helped: false }));
const ask = (token: string, id: string, more: object = {}) => call(env.s, token, "agent_request_review", { task_id: id, summary: "done", what_worked: "small steps", what_didnt: "nothing", lessons: rate(id), ...more });

/** Codex starts a task and runs out; Claude takes it over. */
function handedOver() {
  const t = call(env.s, x.aCodex, "task_create", { title: "Add categories", assigned_agent: "codex", acceptance_criteria: ["works"] });
  call(env.s, x.aCodex, "task_claim", { task_id: t.id });
  call(env.s, x.aCodex, "file_lock_acquire", { path: "src/Categories.js" });
  call(env.s, x.aCodex, "file_lock_acquire", { path: ".brimtail-temp/try.js" });
  out(inMs(HOUR));
  call(env.s, x.aClaude, "task_claim", { task_id: t.id });
  return t.id as string;
}

describe("work both agents did", () => {
  it("both check all of it, and two yeses pass it without the user", () => {
    const id = handedOver();
    back();
    expect(expectCode(() => ask(x.aClaude, id), "invalid").message).toContain("checked_whole");
    ask(x.aClaude, id, { checked_whole: "every button, Codex's part too" });
    const m = env.s.db.get<any>("SELECT body FROM messages WHERE kind = 'review_request' ORDER BY rowid DESC LIMIT 1").body;
    expect(m).toContain("two yeses pass it");
    call(env.s, x.aCodex, "agent_submit_review", { task_id: id, verdict: "approved", notes: "checked all of it" });
    expect(getTask(env.s, x.A.id, id).status).toBe("completed");
    expect(env.s.db.all("SELECT 1 FROM decisions")).toHaveLength(0);
  });

  it("who wrote it is no reason to send it back; a real fault goes to the task's owner", () => {
    const id = handedOver();
    back();
    ask(x.aClaude, id, { checked_whole: "all" });
    for (const title of ["Independent approval needed after handoff", "Independent approval needed for shared implementation", "I can't approve my own code"])
      expectCode(() => call(env.s, x.aCodex, "agent_submit_review", { task_id: id, verdict: "changes_requested", notes: "n", findings: [{ severity: "blocking", title }] }), "invalid");
    expect(listFindings(env.s, x.A.id, id)).toHaveLength(0);
    call(env.s, x.aCodex, "agent_submit_review", { task_id: id, verdict: "changes_requested", notes: "n", findings: [{ severity: "major", title: "Delete button text is invisible" }] });
    expect(getTask(env.s, x.A.id, id)).toMatchObject({ status: "in_progress", assigned_agent: "claude" });
    expect(env.s.db.get<any>("SELECT body FROM messages WHERE kind = 'review_result' ORDER BY rowid DESC LIMIT 1").body).toContain("you fix this, whoever wrote that part");
  });

  it("agents can't ask the user to approve a task, but other questions still go through", () => {
    const id = handedOver();
    expectCode(() => call(env.s, x.aClaude, "agent_request_decision", { kind: "other", title: 'Approve "Add categories"?', question: "ok?", task_id: id }), "invalid");
    expectCode(() => call(env.s, x.aClaude, "agent_request_decision", { kind: "other", title: "Please review: add categories", question: "ok?" }), "invalid");
    call(env.s, x.aClaude, "agent_request_decision", { kind: "missing_requirement", title: "How many colors in Add categories?", question: "8 or 12?", task_id: id });
  });

  it("an approval the user did give counts as the review", () => {
    const id = handedOver();
    const d = createDecision(env.s, x.A.id, { kind: "other", title: 'Approve "Add categories"?', question: "ok?", ref_type: "task", ref_id: id }, { actor: "claude", sessionId: x.aClaudeId } as any);
    answerDecision(env.s, x.A.id, d.id, { answer: "Approve" });
    expect(getTask(env.s, x.A.id, id).status).toBe("completed");
  });
});

describe("the reviewer is out of usage", () => {
  const own = () => {
    const t = call(env.s, x.aClaude, "task_create", { title: "Export", assigned_agent: "claude", acceptance_criteria: ["works"] });
    call(env.s, x.aClaude, "task_claim", { task_id: t.id });
    return t.id as string;
  };

  it("back within hours: the review waits for it, the user isn't asked", () => {
    const id = own();
    out(inMs(4 * HOUR));
    expect(ask(x.aClaude, id).note).toContain("once it's back");
    routeStuckReviews(env.s, x.A.id);
    expect(openReviews()).toHaveLength(0);
    const o = ADMIN["overview.get"](env.s, { project_id: x.A.id });
    expect(JSON.stringify(o)).toContain("reviews it when its usage is back");
  });

  it("also when the limit error itself gave no reset time, but an earlier reading did", () => {
    const id = own();
    out(inMs(HOUR));
    recordUsage(env.s, { agent_id: "codex", source: "limit_error", limit_reached: true });
    ask(x.aClaude, id);
    expect(openReviews()).toHaveLength(0);
  });

  it("away for long: the user is asked once, and the question goes away when it's back", () => {
    const id = own();
    out(inMs(20 * HOUR));
    expect(ask(x.aClaude, id).reviewer).toBe("user");
    expect(openReviews()).toHaveLength(1);
    const o = JSON.stringify(ADMIN["overview.get"](env.s, { project_id: x.A.id }));
    expect(o).toContain("You review this one");
    expect(o).not.toMatch(/decisions? waiting for you/); // listed once, not as a decision too
    back();
    routeStuckReviews(env.s, x.A.id);
    expect(openReviews()).toHaveLength(0);
    expect(env.s.db.all("SELECT 1 FROM messages WHERE recipient = 'codex' AND kind = 'review_request'")).toHaveLength(1);
    call(env.s, x.aCodex, "agent_submit_review", { task_id: id, verdict: "approved", notes: "works" });
    expect(getTask(env.s, x.A.id, id).status).toBe("completed");
  });
});

it("the handoff and the task list the files that were worked on", () => {
  const id = handedOver();
  const pkg = JSON.parse(env.s.db.get<any>("SELECT package FROM handoffs WHERE task_id = ?", id).package);
  expect(pkg.modified_files).toEqual(["src/Categories.js"]);
  expect(taskFiles(env.s, getTask(env.s, x.A.id, id))).toEqual(["src/Categories.js"]);
});

it("a smaller problem nobody fixed stays open after the approval", () => {
  const t = call(env.s, x.aClaude, "task_create", { title: "Year page", assigned_agent: "claude", acceptance_criteria: ["works"] });
  call(env.s, x.aClaude, "task_claim", { task_id: t.id });
  ask(x.aClaude, t.id);
  call(env.s, x.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "fine", findings: [{ severity: "minor", title: "Dark text is hard to read" }] });
  expect(getTask(env.s, x.A.id, t.id).status).toBe("completed");
  expect(listFindings(env.s, x.A.id, t.id).map((f) => f.status)).toEqual(["open"]);
});

it("what an agent tells the user isn't hidden in a thread the user isn't in", () => {
  const send = (token: string, args: object) => call(env.s, token, "agent_send_message", args).id as string;
  const row = (id: string) => env.s.db.get<any>("SELECT reply_to, conversation_id FROM messages WHERE id = ?", id);
  const user = sendMessage(env.s, x.A.id, { body: "Make a page" });
  const note = sendMessage(env.s, x.A.id, { body: "Wrap it up now", recipient: "codex", kind: "task_assignment", thread_of: "codex" }, { actor: "system", sessionId: null } as any);
  const update = send(x.aCodex, { recipient: "user", kind: "progress", body: "Half done", reply_to: note.id });
  expect(row(update)).toEqual({ reply_to: null, conversation_id: user.conversation_id });
  const summary = send(x.aCodex, { recipient: "user", kind: "completion", body: "All done", reply_to: user.id });
  expect(row(summary).reply_to).toBeNull();
  // Answers to the user's own message, and replies between the agents, stay in their threads.
  expect(row(send(x.aCodex, { recipient: "user", body: "Sure", reply_to: user.id })).reply_to).toBe(user.id);
  expect(row(send(x.aCodex, { recipient: "claude", body: "On it", reply_to: note.id })).reply_to).toBe(note.id);
});

it("a Brimtail update's new rules reach the project's own rules files before a new conversation", () => {
  const root = path.join(env.dir, "proj");
  const file = path.join(root, "CLAUDE.md");
  rulesForRun(env.s, x.A.id, "claude", false);
  expect(fs.existsSync(file)).toBe(false); // the user didn't ask for the files here
  fs.writeFileSync(file, "# My own notes");
  writeRulesFiles(env.s, x.A.id);
  const fresh = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, fresh.replace(/You both worked on it\?/, "OLD TEXT"));
  rulesForRun(env.s, x.A.id, "claude", true);
  expect(fs.readFileSync(file, "utf8")).toContain("OLD TEXT"); // only for a new conversation
  rulesForRun(env.s, x.A.id, "claude", false);
  expect(fs.readFileSync(file, "utf8")).toBe(fresh);
  const before = fs.statSync(file).mtimeMs;
  expect(refreshRulesFiles(env.s, x.A.id)).toBe(false);
  expect(fs.statSync(file).mtimeMs).toBe(before);
});

describe("right after a usage reset", () => {
  it("an old 0% reading isn't taken for usage being back", () => {
    out(inMs(-20_000));
    recordUsage(env.s, { agent_id: "codex", source: "limit_error", limit_reached: true, quiet: true });
    const stale = { agent_id: "codex" as const, percent_remaining: 0, weekly_percent_remaining: 84, reset_at: inMs(-20_000), weekly_reset_at: inMs(100 * HOUR), limit_reached: true };
    expect(recordAutoUsage(env.s, stale)).toBeNull();
    expect(usageStatus(env.s, "codex").level).toBe("limit_reached");
    expect(latestSnapshot(env.s, "codex")!.source).toBe("limit_error");
    back();
    expect(usageStatus(env.s, "codex").level).toBe("ok");
  });

  it("reads Codex's own wording of the reset time", () => {
    const now = new Date(2026, 11, 28, 22, 39, 10);
    expect(parseResetFromText("purchase more credits or try again at 10:38 PM.", now)?.justPassed).toBe(true);
    expect(parseResetFromText("or try again at 11:30 PM.", now)).toMatchObject({ justPassed: false, at: new Date(2026, 11, 28, 23, 30).toISOString() });
    expect(parseResetFromText("try again at 2027-01-04", now)).toBeNull();
  });

  const run = (o: Partial<RunOutcome>): RunOutcome => ({ ok: true, cliSession: "c", result: "done", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, ...o });
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  function start(results: Partial<RunOutcome>[], opts: object) {
    env.s.updateSettings({ auto_resume: true });
    updateManagedSettings(env.s, x.A.id, { enabled: true, agents: { claude: false, codex: true } });
    let i = 0;
    const reasons: number[] = [];
    const runner: Runner = async () => (reasons.push(Date.now()), run(results[Math.min(i++, results.length - 1)]));
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null, ...opts }).start({ resumeCheckMs: 20 });
    coordinators.push(c);
    return { c, runs: reasons };
  }

  it("a message arriving in the first moments waits a little instead of failing at once", async () => {
    const { c, runs } = start([{}], { resetGraceMs: 400 });
    out(inMs(-10));
    expect(c.wake(x.A.id, "codex", "a message arrived").action).toBe("skipped");
    await tick(150);
    expect(runs).toHaveLength(0);
    for (let i = 0; i < 60 && !runs.length; i++) await tick();
    expect(runs).toHaveLength(1);
  });

  it("starts as soon as a new reading shows usage, instead of waiting for the next try", async () => {
    const { c, runs } = start([{ ok: false, limitHit: true, error: "You've hit your usage limit" }, {}], { resumeRetryMs: 60_000, resetGraceMs: 0 });
    out(inMs(-10));
    c.wake(x.A.id, "codex", "its usage limit has reset", false, true);
    (c as any).slot(x.A.id, "codex").resumeTry = 1;
    for (let i = 0; i < 60 && !(c as any).slot(x.A.id, "codex").retryTimer; i++) await tick();
    expect(runs).toHaveLength(1);
    back();
    for (let i = 0; i < 60 && runs.length < 2; i++) await tick();
    expect(runs).toHaveLength(2);
  });
});
