// Workers: Brimtail starts them for one job while an agent is busy, and takes their access away after it.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentId } from "@brimtail/shared-types";
import { claudeArgs, codexArgs, ManagedCoordinator, setCoordinator, updateManagedSettings, type RunOutcome, type RunSpec } from "../src/managed.js";
import { ADMIN } from "../src/adminApi.js";
import { cleanupWorkers } from "../src/workers.js";
import { workerName } from "../src/domains/workers.js";
import { setPaused } from "../src/domains/pause.js";
import { createProject, resolveToken } from "../src/domains/projects.js";
import { sendMessage } from "../src/domains/messages.js";
import { createTask, getTask, listTaskEvents, taskQueue } from "../src/domains/tasks.js";
import { recordUsage } from "../src/domains/usage.js";
import { call, makeStudio } from "./helpers.js";

type Fake = { spec: RunSpec; token: string; worker: string | null; end: (o?: Partial<RunOutcome>) => void; ended: boolean };
const base: RunOutcome = { ok: true, cliSession: "c1", result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, reportedModel: "model-x" };

let env: ReturnType<typeof makeStudio>;
let c: ManagedCoordinator;
let P: string;
let runs: Fake[];
const s = () => env.s;
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => unknown) => {
  for (let i = 0; i < 200 && !f(); i++) await tick(10);
  expect(f()).toBeTruthy();
};

beforeEach(() => {
  env = makeStudio();
  runs = [];
  const root = path.join(env.dir, "game");
  fs.mkdirSync(root);
  P = createProject(env.s, { name: "Game", root_path: root }).id;
  c = new ManagedCoordinator(
    env.s,
    (spec, onStart) =>
      new Promise((done) => {
        const token = fs.readFileSync(spec.tokenFile, "utf8");
        const f: Fake = { spec, token, worker: workerName(env.s, resolveToken(env.s, token).sessionId), ended: false, end: (o = {}) => { f.ended = true; done({ ...base, ...o }); } };
        runs.push(f);
        onStart(() => f.end({ ok: false, stopped: true, error: "Stopped" }));
      }),
    { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null, reviewWaitMs: 0, pauseGraceMs: 30 },
  ).start();
  setCoordinator(c);
  updateManagedSettings(env.s, P, { enabled: true, workers: true, agents: { claude: true, codex: true }, max_runs_per_hour: 0 });
});
afterEach(async () => {
  c.dispose();
  setCoordinator(null);
  await tick();
  env.cleanup();
});

const task = (title: string, agent: AgentId | null, more = {}) => createTask(s(), P, { title, status: "planned", assigned_agent: agent, acceptance_criteria: ["works"], ...more });
/** Starts the main AI and lets it claim a task of its own, so it's busy. */
async function busy(agent: AgentId, title = `${agent} big task`) {
  const t = task(title, agent);
  c.wake(P, agent, "test", true);
  await until(() => runs.some((r) => r.spec.agent === agent && !r.worker && !r.ended));
  const main = runs.findLast((r) => r.spec.agent === agent && !r.worker)!;
  call(s(), main.token, "session_start");
  call(s(), main.token, "task_claim", { task_id: t.id });
  return { main, t };
}
const work = (f: Fake, id: string, files: string[] = []) => {
  call(s(), f.token, "session_start");
  call(s(), f.token, "task_claim", { task_id: id });
  for (const x of files) call(s(), f.token, "file_lock_acquire", { path: x });
};
const lines = () => s().db.all<{ body: string }>("SELECT body FROM messages WHERE sender = 'system' ORDER BY rowid").map((m) => m.body);
const workerRun = (name: string) => runs.findLast((r) => r.worker === name)!;

describe("reviews", () => {
  it("a worker does the waiting review while the main AI carries on, then loses its access", async () => {
    const codex = await busy("codex", "Shop menu");
    const claude = await busy("claude");
    call(s(), codex.main.token, "agent_request_review", { task_id: codex.t.id, summary: "done", what_worked: "all" });
    expect(c.checkWorkers()).toEqual(["Claude-Worker-1"]);
    expect(c.checkWorkers()).toEqual([]); // one place, and the review is taken
    await until(() => workerRun("Claude-Worker-1"));
    const w = workerRun("Claude-Worker-1");
    expect(w.spec.prompt).toContain("You are Claude-Worker-1");
    expect(w.spec.prompt).toContain(codex.t.id);
    // The main AI doesn't see it, and can't do it twice.
    expect(taskQueue(s(), P, "claude").some((t) => t.id === codex.t.id)).toBe(false);
    expect(() => call(s(), claude.main.token, "agent_submit_review", { task_id: codex.t.id, verdict: "approved", notes: "x" })).toThrow(/Claude-Worker-1 is reviewing this/);
    const start = call(s(), w.token, "session_start");
    expect(start.you.name).toBe("Claude-Worker-1");
    expect(start.inbox).toBeUndefined();
    expect(start.queue.map((t: any) => t.id)).toEqual([codex.t.id]);
    call(s(), w.token, "agent_submit_review", { task_id: codex.t.id, verdict: "approved", notes: "Works: 12 of 12 tests pass." });
    w.end();
    await until(() => !c.workers.running().length);
    expect(getTask(s(), P, codex.t.id).status).toBe("completed");
    expect(() => call(s(), w.token, "session_whoami")).toThrow(/revoked/);
    expect(s().db.get<any>("SELECT status, model FROM workers")).toEqual({ status: "done", model: "model-x" });
    // In the chat under its own name, with its model; and its main AI is told without being woken.
    const said = s().db.get<any>("SELECT metadata, sender, sender_session_id AS id FROM messages WHERE kind = 'review_result'");
    expect([said.sender, workerName(s(), said.id), JSON.parse(said.metadata).model]).toEqual(["claude", "Claude-Worker-1", "model-x"]);
    expect(lines()).toContain(`Brimtail started Claude-Worker-1: review of "Shop menu" (Codex's work).`);
    expect(lines().filter((x) => x === `Claude-Worker-1 is done: reviewed "Shop menu": approved.`)).toHaveLength(2);
    // You get it as a line in the chat; the copy for its main AI is marked, so the chat shows it once.
    const copies = s().db.all<any>("SELECT recipient, metadata FROM messages WHERE body LIKE 'Claude-Worker-1 is done:%'").map((m) => [m.recipient, !!JSON.parse(m.metadata).repeats_activity]);
    expect(copies.sort()).toEqual([["claude", true], ["user", false]]);
    expect(claude.main.ended).toBe(false);
  });

  it("nobody approves their own side: a worker never gets or answers its own AI's work", async () => {
    const claude = await busy("claude", "Mine");
    call(s(), claude.main.token, "agent_request_review", { task_id: claude.t.id, summary: "done", what_worked: "all" });
    const next = task("Next", "claude");
    call(s(), claude.main.token, "task_claim", { task_id: next.id });
    expect(c.checkWorkers()).toEqual([]); // Codex isn't busy: it reviews this itself
    task("Third", "claude");
    expect(c.checkWorkers()).toEqual(["Claude-Worker-1"]);
    await until(() => workerRun("Claude-Worker-1"));
    expect(() => call(s(), workerRun("Claude-Worker-1").token, "agent_submit_review", { task_id: claude.t.id, verdict: "approved", notes: "x" })).toThrow(/one job/);
  });

  it("a pause doesn't use up the worker's try, but stopping it yourself does", async () => {
    const codex = await busy("codex", "Shop menu");
    await busy("claude");
    call(s(), codex.main.token, "agent_request_review", { task_id: codex.t.id, summary: "done", what_worked: "all" });
    expect(c.checkWorkers()).toEqual(["Claude-Worker-1"]);
    await until(() => workerRun("Claude-Worker-1"));
    c.pause(P);
    await until(() => !c.workers.running().length);
    expect(s().db.get<any>("SELECT status FROM workers")!.status).toBe("interrupted");
    await until(() => runs.every((r) => r.ended));
    c.resume(P);
    await until(() => runs.some((r) => r.spec.agent === "claude" && !r.worker && !r.ended));
    expect(c.checkWorkers()).toEqual(["Claude-Worker-1"]);
    await until(() => workerRun("Claude-Worker-1") && !workerRun("Claude-Worker-1").ended);
    await c.workers.stop({ projectId: P });
    expect(c.workers.nextJob(P, "claude")).toBe(null);
  });

  it("a review a worker didn't finish goes back to the main AI, and no second worker tries it", async () => {
    const codex = await busy("codex", "Shop menu");
    await busy("claude");
    call(s(), codex.main.token, "agent_request_review", { task_id: codex.t.id, summary: "done", what_worked: "all" });
    c.checkWorkers();
    await until(() => workerRun("Claude-Worker-1"));
    workerRun("Claude-Worker-1").end({ ok: false, error: "Exited with code 1" });
    await until(() => !c.workers.running().length);
    expect(s().db.get<any>("SELECT status FROM workers").status).toBe("failed");
    expect(taskQueue(s(), P, "claude").some((t) => t.id === codex.t.id && t.step === "2_review")).toBe(true);
    expect(lines().some((x) => /didn't finish the review of "Shop menu"/.test(x))).toBe(true);
    expect(c.checkWorkers()).toEqual([]);
  });
});

describe("tasks", () => {
  it("does a ready task next to the main AI, never one whose files are in use", async () => {
    const claude = await busy("claude");
    call(s(), claude.main.token, "file_lock_acquire", { path: "src/app.js" });
    const taken = task("Same file", "claude", { related_files: ["src/App.js"] });
    const waiting = task("Later", "claude", { depends_on: [claude.t.id] });
    const free = task("Free one", "claude", { related_files: ["src/menu.js"] });
    expect(c.checkWorkers()).toEqual(["Claude-Worker-1"]);
    await until(() => workerRun("Claude-Worker-1"));
    const w = workerRun("Claude-Worker-1");
    expect(s().db.get<any>("SELECT task_id FROM workers").task_id).toBe(free.id);
    work(w, free.id, ["src/menu.js"]);
    // The lock belongs to the worker, not to "claude".
    expect(() => call(s(), claude.main.token, "file_lock_acquire", { path: "src/menu.js" })).toThrow(/locked by Claude-Worker-1/);
    expect(() => call(s(), claude.main.token, "task_claim", { task_id: free.id })).toThrow(/Claude-Worker-1 is doing this/);
    for (const [tool, args] of [["task_claim", { task_id: taken.id }], ["task_create", { title: "x" }], ["handoff_create", {}], ["agent_submit_review", { task_id: free.id, verdict: "approved", notes: "x" }]] as const)
      expect(() => call(s(), w.token, tool, args), tool).toThrow();
    const guard = JSON.parse(fs.readFileSync(path.join(s().dataDir, "guard", fs.readdirSync(path.join(s().dataDir, "guard")).find((f) => f.startsWith("locks-") && f.includes(s().db.get<any>("SELECT run_id FROM workers").run_id))!), "utf8"));
    expect(guard.map((l: any) => [l.path, l.by])).toEqual(expect.arrayContaining([["src/menu.js", undefined], ["src/app.js", "Claude"]]));
    call(s(), w.token, "agent_request_review", { task_id: free.id, summary: "done", what_worked: "all", files: ["src/menu.js"] });
    w.end();
    await until(() => !c.workers.running().length);
    expect(s().db.get("SELECT 1 FROM file_locks WHERE path = 'src/menu.js'")).toBeUndefined();
    expect(getTask(s(), P, free.id)).toMatchObject({ status: "under_review", assigned_agent: "claude" });
    expect(listTaskEvents(s(), P, free.id).find((e) => e.kind === "claim")!.actor_name).toBe("Claude-Worker-1");
    expect(getTask(s(), P, waiting.id).status).toBe("planned");
    // Changes asked for later: the main AI makes them.
    await until(() => runs.some((r) => r.spec.agent === "codex"));
    call(s(), runs.find((r) => r.spec.agent === "codex")!.token, "agent_submit_review", { task_id: free.id, verdict: "changes_requested", notes: "no", findings: [{ severity: "major", title: "Button does nothing" }] });
    call(s(), claude.main.token, "task_claim", { task_id: free.id });
  });

  it("a task it couldn't finish goes back with its files and notes", async () => {
    const { main } = await busy("claude");
    const t = task("Half", "claude");
    c.checkWorkers();
    await until(() => workerRun("Claude-Worker-1"));
    const w = workerRun("Claude-Worker-1");
    work(w, t.id, ["src/Half.js"]);
    call(s(), w.token, "task_update", { task_id: t.id, progress: "Menu opens, buying is missing" });
    w.end();
    await until(() => !c.workers.running().length);
    const back = lines().find((x) => /didn't finish "Half"/.test(x))!;
    expect(back).toContain("src/Half.js");
    expect(back).toContain("buying is missing");
    call(s(), main.token, "task_claim", { task_id: t.id });
    expect(c.checkWorkers()).toEqual([]);
  });

  it("keeps to your limit, with a number each", async () => {
    await busy("claude");
    for (const n of [1, 2, 3, 4]) task(`T${n}`, "claude");
    s().updateSettings({ workers_per_agent: 2 });
    expect(c.checkWorkers()).toEqual(["Claude-Worker-1", "Claude-Worker-2"]);
    expect(s().updateSettings({ workers_per_agent: 9 }).workers_per_agent).toBe(3);
    expect(s().updateSettings({ workers_per_agent: 0 }).workers_per_agent).toBe(1);
  });
});

describe("when none starts", () => {
  it("off by default, main AI not busy, low usage, paused, stopped", async () => {
    updateManagedSettings(s(), P, { workers: false });
    const { main } = await busy("claude");
    task("Free", "claude");
    expect(c.checkWorkers()).toEqual([]);
    updateManagedSettings(s(), P, { workers: true });
    recordUsage(s(), { agent_id: "claude", source: "manual", percent_remaining: 24 } as any);
    expect(c.checkWorkers()).toEqual([]);
    recordUsage(s(), { agent_id: "claude", source: "manual", percent_remaining: 60 } as any);
    setPaused(s(), P, true);
    expect(c.checkWorkers()).toEqual([]);
    setPaused(s(), P, false);
    s().db.run("UPDATE tasks SET status = 'planned', owner_session_id = NULL");
    expect(c.checkWorkers()).toEqual([]); // between tasks: it picks its own next one
    main.end();
    await tick();
    expect(c.checkWorkers()).toEqual([]);
  });

  it("switching it off lets a running worker finish and starts no new one", async () => {
    await busy("claude");
    task("A", "claude");
    task("B", "claude");
    c.checkWorkers();
    await until(() => workerRun("Claude-Worker-1"));
    updateManagedSettings(s(), P, { workers: false });
    expect(workerRun("Claude-Worker-1").ended).toBe(false);
    workerRun("Claude-Worker-1").end();
    await until(() => !c.workers.running().length);
    expect(c.checkWorkers()).toEqual([]);
  });
});

describe("stopping", () => {
  const one = async () => {
    const m = await busy("claude");
    const t = task("Job", "claude");
    c.checkWorkers();
    await until(() => workerRun("Claude-Worker-1"));
    const w = workerRun("Claude-Worker-1");
    work(w, t.id, ["src/job.js"]);
    return { w, t, main: m.main };
  };
  const gone = (w: Fake) => {
    expect(() => resolveToken(s(), w.token)).toThrow(/revoked/);
    expect(s().db.get("SELECT 1 FROM file_locks WHERE path = 'src/job.js'")).toBeUndefined();
    expect(fs.existsSync(w.spec.tokenFile)).toBe(false);
    expect(s().db.get("SELECT 1 FROM workers WHERE status = 'running'")).toBeUndefined();
  };

  it("pause tells it to stop, then stops it", async () => {
    const { w, t } = await one();
    c.pause(P);
    expect(call(s(), w.token, "task_get", { task_id: t.id }).studio_notice).toMatch(/paused the studio.*back to your main AI/);
    await until(() => !c.workers.running().length);
    gone(w);
    expect(getTask(s(), P, t.id).owner_session_id).toBeNull();
  });

  it("emergency stop ends workers and the main AI, and nothing starts again by itself", async () => {
    const { w } = await one();
    ADMIN["emergency.stop"](s(), {});
    await until(() => !c.workers.running().length);
    gone(w);
    ADMIN["emergency.resume"](s(), {});
    await tick(40);
    expect(runs.filter((r) => !r.ended)).toEqual([]);
    expect(c.checkWorkers()).toEqual([]);
  });

  it("closing Brimtail takes the key away and gives the work back", async () => {
    const { w } = await one();
    c.shutdown();
    gone(w);
  });

  it("after a crash, the next start cleans up what was left", async () => {
    const { w, t } = await one();
    (c.workers as any).live.clear();
    fs.writeFileSync(w.spec.tokenFile, w.token);
    expect(cleanupWorkers(s())).toBe(1);
    gone(w);
    expect(getTask(s(), P, t.id)).toMatchObject({ status: "in_progress", owner_session_id: null });
    expect(cleanupWorkers(s())).toBe(0);
  });

  it("out of usage: the work goes back, and the usage limit is known", async () => {
    const { w } = await one();
    w.end({ ok: false, limitHit: true, error: "You've hit your usage limit" });
    await until(() => !c.workers.running().length);
    gone(w);
    expect(lines().some((x) => /ran out of usage/.test(x))).toBe(true);
  });
});

it("a model that can't be used: it takes the standard one and says so", async () => {
  updateManagedSettings(s(), P, { models: { claude: { model: "gone-1", effort: "high" }, codex: { model: "", effort: "" } } });
  await busy("claude");
  task("Job", "claude");
  c.checkWorkers();
  await until(() => workerRun("Claude-Worker-1"));
  expect(workerRun("Claude-Worker-1").spec.model).toBe("gone-1");
  workerRun("Claude-Worker-1").end({ ok: false, error: "API error: model: gone-1 not found" });
  await until(() => runs.filter((r) => r.worker).length === 2);
  expect(workerRun("Claude-Worker-1").spec).toMatchObject({ model: "", effort: "" });
  expect(lines()).toContain("Claude-Worker-1 couldn't use gone-1, so it uses Claude's standard model for this job.");
});

it("a worker's messages don't use up its main AI's inbox, and it stays out of the main AI's own session", async () => {
  const { main } = await busy("claude");
  const t = task("Job", "claude");
  c.checkWorkers();
  await until(() => workerRun("Claude-Worker-1"));
  sendMessage(s(), P, { recipient: "claude", body: "Use blue buttons please everywhere" });
  const w = workerRun("Claude-Worker-1");
  work(w, t.id);
  expect(() => call(s(), w.token, "agent_read_inbox")).toThrow(/worker/);
  expect(call(s(), main.token, "agent_read_inbox").messages.some((m: any) => /blue buttons/.test(m.body))).toBe(true);
  w.end();
  await until(() => !c.workers.running().length);
  main.end();
  await until(() => runs.filter((r) => !r.worker).length > 1);
  const last = runs.findLast((r) => !r.worker)!;
  expect(last.worker).toBeNull();
});

it("the screens show a worker by name, and you can stop one", async () => {
  await busy("claude");
  const t = task("Job", "claude");
  c.checkWorkers();
  await until(() => workerRun("Claude-Worker-1"));
  const w = workerRun("Claude-Worker-1");
  work(w, t.id, ["src/job.js"]);
  const row = () => (ADMIN["agents.monitor"]!(s(), { project_id: P }) as any[]).find((x) => x.session.worker === "Claude-Worker-1");
  expect(row()).toMatchObject({ state: "running", current_task: { title: "Job" }, locks: ["src/job.js"] });
  const state = ADMIN["managed.get"]!(s(), { project_id: P }) as any;
  expect(state.workers).toMatchObject([{ name: "Claude-Worker-1", job: "task", title: "Job" }]);
  expect(ADMIN["workers.stop"]!(s(), { project_id: P, id: row().worker_id })).toEqual({ ok: true });
  await until(() => !c.workers.running().length);
  expect(row()?.state).not.toBe("running");
  expect(ADMIN["workers.stop"]!(s(), { project_id: P, id: "wrk_none" })).toEqual({ ok: false });
});

it("runs of Claude and Codex can't start their own sub-agents or reach other chats", () => {
  const spec = { agent: "claude", permission: "full", model: "", effort: "", cliSession: null, dataDir: "x", tokenFile: "y", roots: [] } as any;
  const a = claudeArgs(spec, "m.json", "id");
  const off = a.slice(a.indexOf("--disallowedTools") + 1, a.indexOf("--output-format"));
  expect(off).toEqual(expect.arrayContaining(["Agent", "Task", "SendMessage", "ListAgents", "RemoteTrigger", "CronCreate"]));
  expect(codexArgs({ ...spec, agent: "codex" }).join(" ")).toMatch(/features\.multi_agent=false .*features\.multi_agent_v2=false/);
});
