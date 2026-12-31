// Phase 1: handoff rule, wake-up retries, self-review block, watchdog, loop breaker, backups.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ManagedCoordinator, buildPrompt, cliRunner, updateManagedSettings, type RunOutcome, type Runner } from "../src/managed.js";
import { createProject } from "../src/domains/projects.js";
import { sendMessage } from "../src/domains/messages.js";
import { recordUsage } from "../src/domains/usage.js";
import { getTask } from "../src/domains/tasks.js";
import { applyPendingRestore, createBackup, dailyBackup, listBackups, scheduleRestore } from "../src/backup.js";
import { Db } from "../src/db.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await tick();
}
const outcome = (o: Partial<RunOutcome> = {}): RunOutcome => ({ ok: true, cliSession: "cli-1", result: "done", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, ...o });

describe("handoff rule", () => {
  function threeTasks() {
    const seed = seedTwoProjects(env.s);
    const mk = (title: string) => call(env.s, seed.aClaude, "task_create", { title, assigned_agent: "claude", acceptance_criteria: ["works"] });
    const started = mk("Started work");
    call(env.s, seed.aClaude, "task_claim", { task_id: started.id });
    const notStarted = mk("Not started yet");
    const inReview = mk("Waiting for review");
    call(env.s, seed.aClaude, "task_claim", { task_id: inReview.id });
    call(env.s, seed.aClaude, "agent_request_review", { task_id: inReview.id, summary: "please review this one" });
    const own = call(env.s, seed.aCodex, "task_create", { title: "Codex's own task", assigned_agent: "codex" });
    return { seed, started, notStarted, inReview, own };
  }

  it("when Claude runs out, only its STARTED tasks move to Codex; the rest stay with Claude", () => {
    const { seed, started, notStarted, inReview } = threeTasks();
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true });
    const moved = getTask(env.s, seed.A.id, started.id);
    expect([moved.assigned_agent, moved.status, moved.handed_off_from]).toEqual(["codex", "assigned", "claude"]);
    expect(getTask(env.s, seed.A.id, notStarted.id).assigned_agent).toBe("claude");
    expect(getTask(env.s, seed.A.id, inReview.id).assigned_agent).toBe("claude");
    const h = env.s.db.get<any>("SELECT * FROM handoffs WHERE task_id = ?", started.id);
    expect(JSON.parse(h.package).next_steps.join(" | ")).toMatch(/Finish your own tasks first.*ask Claude to review/);
  });

  it("Codex's queue puts its own work first and the handed-over task last, with a note", () => {
    const { seed, started, own } = threeTasks();
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true });
    const q = call(env.s, seed.aCodex, "task_get_queue");
    const ids = q.map((t: any) => t.id);
    expect(ids.indexOf(own.id)).toBeLessThan(ids.indexOf(started.id));
    expect(q.find((t: any) => t.id === started.id).note).toMatch(/finish your own tasks first.*ask claude to review/i);
  });

  it("an agent's own handoff_create moves a started task too (and one it named without starting it)", () => {
    const { seed, started, notStarted } = threeTasks();
    call(env.s, seed.aClaude, "handoff_create", { reason: "low usage", task_id: started.id });
    call(env.s, seed.aClaude, "handoff_create", { reason: "low usage", task_id: notStarted.id });
    expect(getTask(env.s, seed.A.id, started.id)).toMatchObject({ assigned_agent: "codex", handed_off_from: "claude" });
    expect(getTask(env.s, seed.A.id, notStarted.id)).toMatchObject({ assigned_agent: "codex", handed_off_from: null });
  });

  it("the finished task goes back to the agent that started it for review", () => {
    const { seed, started, inReview } = threeTasks();
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true });
    recordUsage(env.s, { agent_id: "claude", source: "adapter", percent_remaining: 100 });
    // Codex has a review waiting, which now comes before claiming new work.
    expectCode(() => call(env.s, seed.aCodex, "task_claim", { task_id: started.id }), "conflict");
    env.s.db.run("UPDATE tasks SET status='cancelled' WHERE id=?", inReview.id); // that review is dealt with
    call(env.s, seed.aCodex, "task_claim", { task_id: started.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: started.id, summary: "finished the handed-over task" });
    expectCode(() => call(env.s, seed.aCodex, "agent_submit_review", { task_id: started.id, verdict: "approved", notes: "looks fine" }), "forbidden");
    const t = call(env.s, seed.aClaude, "agent_submit_review", { task_id: started.id, verdict: "approved", notes: "verified by running it" });
    expect(t.last_review.verdict).toBe("approved");
  });
});

describe("independent review is enforced", () => {
  it("an agent can't approve or reject its own task; the other agent and the user can", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Build it", assigned_agent: "codex" });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "ready for review" });
    for (const verdict of ["approved", "changes_requested"])
      expectCode(() => call(env.s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict, notes: "self" }), "forbidden");
    expect(call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "fix x", findings: [{ severity: "minor", title: "needs a fix" }] }).last_review.verdict).toBe("changes_requested");
  });
});

describe("wake-up retries after a usage reset (3 tries, then ask the user)", () => {
  function setup(results: Partial<RunOutcome>[]) {
    const folder = fs.mkdtempSync(path.join(env.dir, "p-"));
    const p = createProject(env.s, { name: "R", root_path: folder });
    updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: false } });
    env.s.updateSettings({ auto_resume: true });
    let i = 0;
    const runs: string[] = [];
    const runner: Runner = async (spec) => {
      runs.push(spec.agent);
      return outcome(results[Math.min(i++, results.length - 1)]);
    };
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null, resumeRetryMs: 30, resetGraceMs: 0 }).start({ resumeCheckMs: 20 });
    coordinators.push(c);
    return { p, c, runs };
  }
  const titles = () => env.s.db.all<any>("SELECT title FROM notifications ORDER BY created_at").map((n) => n.title);
  const limit = { ok: false, limitHit: true, error: "You've hit your usage limit" };

  it("tries 3 times, 5 minutes apart in real use, notifies each time, then says user input is needed", async () => {
    const { c, p, runs } = setup([limit]);
    // Claude is out of usage until a reset a moment from now; a message for it is held back...
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true, reset_at: new Date(Date.now() + 700).toISOString() });
    expect(c.wake(p.id, "claude", "a message arrived").action).toBe("skipped");
    // ...then the reset time passes and the wake-up cycle starts on its own.
    await until(() => titles().some((t) => /user input needed/.test(t)));
    expect(runs.length).toBe(3);
    const t = titles().join("\n");
    expect(t).toMatch(/Claude usage reset: starting Claude again \(try 1 of 3\)/);
    expect(t).toMatch(/try 2 of 3/);
    expect(t).toMatch(/try 3 of 3/);
    expect(t).toMatch(/Tried to wake Claude 3 times after its reset; user input needed/);
    expect(c.state(p.id).agents.claude.paused_reason).toMatch(/waiting for you/);
    await tick(150);
    expect(runs.length).toBe(3); // and it really stops
  });

  it("stops retrying as soon as a try gets through", async () => {
    const { c, p, runs } = setup([limit, {}]);
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true, reset_at: new Date(Date.now() + 150).toISOString() });
    c.wake(p.id, "claude", "a message arrived");
    await until(() => runs.length >= 2);
    await tick(150);
    expect(runs.length).toBe(2);
    expect(titles().some((t) => /user input needed/.test(t))).toBe(false);
    expect(c.state(p.id).agents.claude.resume_try).toBeNull();
  });

  it("keeps a new reset time reported by the failed run", async () => {
    const later = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const reading = { percent_remaining: 0, weekly_percent_remaining: 40, reset_at: later, weekly_reset_at: null, limit_reached: true };
    const { c, p } = setup([{ ...limit, usageReading: reading }]);
    c.wake(p.id, "claude", "go");
    await until(() => !!env.s.db.get("SELECT 1 FROM usage_snapshots WHERE source = 'limit_error'"));
    expect(env.s.db.get<any>("SELECT reset_at FROM usage_snapshots WHERE source = 'limit_error'").reset_at).toBe(later);
  });

  it("a limit hit right at the reset time is a quiet retry: no 'out of usage' notice, no handoff", async () => {
    const clock = new Date();
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(clock.getTime() - 60_000)).replace(" ", "").toLowerCase();
    const { c, p, runs } = setup([{ ok: false, limitHit: true, error: `You've hit your 5-hour limit · resets ${fmt} (UTC)` }, {}]);
    c.wake(p.id, "claude", "go");
    await until(() => runs.length >= 2); // the retry came by itself
    expect(env.s.db.get("SELECT 1 FROM messages WHERE body LIKE 'Usage update%'")).toBeUndefined();
    expect(env.s.db.get("SELECT 1 FROM handoffs")).toBeUndefined();
    expect(titles().some((t) => /reached its usage limit/.test(t))).toBe(false);
  });
});

describe("loop breaker", () => {
  it("pauses managed mode after N runs with no progress; a message from the user resumes it", async () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "l-"));
    const p = createProject(env.s, { name: "L", root_path: folder });
    updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: true }, loop_limit: 3 });
    const runs: string[] = [];
    // Each run just pings the other agent: lots of chatter, no task/memory progress.
    const runner: Runner = async (spec) => {
      runs.push(spec.agent);
      sendMessage(env.s, p.id, { recipient: spec.agent === "claude" ? "codex" : "claude", body: "ping" }, { actor: spec.agent, sessionId: null });
      return outcome();
    };
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
    coordinators.push(c);
    sendMessage(env.s, p.id, { recipient: "claude", body: "start" });
    await until(() => !!c.state(p.id).loop_paused);
    await tick(100);
    const n = runs.length;
    expect(c.state(p.id).loop_paused).toMatch(/no task, memory or checkpoint progress/);
    expect(n).toBeLessThanOrEqual(5);
    sendMessage(env.s, p.id, { recipient: "codex", body: "ping" }, { actor: "claude", sessionId: null });
    await tick(80);
    expect(runs.length).toBe(n); // still paused
    sendMessage(env.s, p.id, { recipient: "claude", body: "ok, carry on" }); // the user steps in
    await until(() => runs.length > n);
    expect(runs.length).toBeGreaterThan(n);
  });
});

describe("watchdog", () => {
  it("a run that prints nothing is stopped as stalled", async () => {
    // A stand-in "CLI": node itself, told to sit silently for 20 s; the watchdog allows 300 ms.
    const tokenFile = path.join(env.dir, "x.token");
    fs.writeFileSync(tokenFile, "t");
    const started = Date.now();
    const r = await cliRunner(
      { agent: "codex", cwd: env.dir, prompt: "", cliSession: null, tokenFile, dataDir: env.dir, permission: "safe", timeoutMs: 0, stallMs: 300, command: { cmd: process.execPath, pre: ["-e", "setTimeout(() => {}, 20000)"] } },
      () => {},
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r).toMatchObject({ ok: false, stalled: true });
    expect(r.error).toMatch(/Stalled: printed nothing/);
  });
});

describe("backups", () => {
  it("backs up, lists, and restores on the next start (current data saved first)", () => {
    const seed = seedTwoProjects(env.s);
    const b = createBackup(env.s, "manual");
    expect(listBackups(env.s).map((x) => x.name)).toContain(b.name);
    createProject(env.s, { name: "Made after the backup" });
    const r = scheduleRestore(env.s, b.name);
    expect(r.safety_backup).toMatch(/^before-restore-/);
    env.s.db.close();
    expect(applyPendingRestore(env.dir)).toBe(b.name);
    const db = new Db(path.join(env.dir, "studio.sqlite"));
    const names = db.all<any>("SELECT name FROM projects").map((x) => x.name);
    db.close();
    expect(names).toContain(seed.A.name);
    expect(names).not.toContain("Made after the backup");
    expect(applyPendingRestore(env.dir)).toBeNull(); // applied once only
    (env.s.db as any).close = () => {}; // already closed; let cleanup run
  });

  it("only one automatic backup a day, and odd names are refused", () => {
    expect(dailyBackup(env.s)).not.toBeNull();
    expect(dailyBackup(env.s)).toBeNull();
    expectCode(() => scheduleRestore(env.s, "../studio.sqlite"), "invalid");
  });
});

describe("instructions", () => {
  it("tell agents the work order and to hand off only started tasks", () => {
    const p = buildPrompt("P", "codex", "x");
    expect(p).toMatch(/finish the task you're on, then reviews waiting for you, then your next task\. Never wait for a review/);
    expect(p).toMatch(/for each task you've started \(keep the ones you haven't\)/);
  });
});

describe("test-run fixes: reset timing, plans, activity notices", () => {
  it("reads the reset time from a Claude limit message, and spots one that just passed", async () => {
    const { parseResetFromText } = await import("../src/usageReaders.js");
    const msg = "You've hit your 5-hour limit · resets 4:50pm (America/New_York) · out of usage credits";
    expect(parseResetFromText(msg, new Date("2026-12-02T21:50:32Z"))).toEqual({ at: "2026-12-02T21:50:00.000Z", justPassed: true });
    expect(parseResetFromText(msg, new Date("2026-12-02T18:00:00Z"))).toEqual({ at: "2026-12-02T21:50:00.000Z", justPassed: false });
    expect(parseResetFromText("no time here")).toBeNull();
  });
});

describe("model picker", () => {
  it("saves each agent's model and effort, rejects odd names, and passes them to the CLIs", async () => {
    const { claudeArgs, codexArgs, getManagedSettings, updateManagedSettings } = await import("../src/managed.js");
    const folder = fs.mkdtempSync(path.join(env.dir, "m-"));
    const p = createProject(env.s, { name: "M", root_path: folder });
    expect(getManagedSettings(env.s, p.id).models).toEqual({ claude: { model: "", effort: "" }, codex: { model: "", effort: "" } });
    updateManagedSettings(env.s, p.id, { models: { claude: { model: "sonnet", effort: "medium" } } as any });
    updateManagedSettings(env.s, p.id, { models: { codex: { model: "gpt-6-astra", effort: "low" } } as any });
    expect(getManagedSettings(env.s, p.id).models).toEqual({ claude: { model: "sonnet", effort: "medium" }, codex: { model: "gpt-6-astra", effort: "low" } });
    expectCode(() => updateManagedSettings(env.s, p.id, { models: { claude: { model: "--dangerously-skip-permissions", effort: "" } } as any }), "invalid");
    expectCode(() => updateManagedSettings(env.s, p.id, { models: { claude: { model: "sonnet", effort: "turbo" } } as any }), "invalid");
    const spec = { agent: "claude", cwd: folder, prompt: "", cliSession: null, tokenFile: "t", dataDir: "d", permission: "safe", timeoutMs: 0, model: "sonnet", effort: "medium" } as any;
    const ca = claudeArgs(spec, "mcp.json", "id");
    expect(ca.slice(ca.indexOf("--model"), ca.indexOf("--model") + 4)).toEqual(["--model", "sonnet", "--effort", "medium"]);
    const xa = codexArgs({ ...spec, agent: "codex", model: "gpt-6-astra", effort: "low" });
    expect(xa).toContain('model="gpt-6-astra"');
    expect(xa).toContain('model_reasoning_effort="low"');
    expect(claudeArgs({ ...spec, model: "", effort: "" }, "m", "i")).not.toContain("--model");
  });
});
