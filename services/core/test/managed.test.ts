// Managed mode rules, tested with a fake runner (no real CLI, no usage spent).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ManagedCoordinator, buildPrompt, updateManagedSettings, type RunOutcome, type Runner, type RunSpec } from "../src/managed.js";
import { createProject, resolveToken } from "../src/domains/projects.js";
import { createConversation, sendMessage } from "../src/domains/messages.js";
import { recordUsage } from "../src/domains/usage.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
/** Waits until `check` passes (up to 3 s), so tests don't depend on how busy the PC is. */
async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await tick(20);
}
const outcome = (o: Partial<RunOutcome> = {}): RunOutcome => ({ ok: true, cliSession: "cli-1", result: "done", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, ...o });

function fake() {
  const calls: { spec: RunSpec; finish: (o?: Partial<RunOutcome>) => void; stopped: boolean; tokenAtStart: string | null }[] = [];
  const runner: Runner = (spec, onStart) =>
    new Promise((resolve) => {
      const c = {
        spec,
        stopped: false,
        tokenAtStart: fs.existsSync(spec.tokenFile) ? fs.readFileSync(spec.tokenFile, "utf8") : null,
        finish: (o: Partial<RunOutcome> = {}) => resolve(outcome(o)),
      };
      calls.push(c);
      onStart(() => {
        c.stopped = true;
        resolve(outcome({ ok: false, stopped: true }));
      });
    });
  return { runner, calls };
}

function setup(agents = { claude: true, codex: true }) {
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  const p = createProject(env.s, { name: "Managed P", root_path: folder });
  updateManagedSettings(env.s, p.id, { enabled: true, agents });
  const f = fake();
  const c = new ManagedCoordinator(env.s, f.runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
  coordinators.push(c);
  return { p, c, ...f };
}

it("gives back its places in Blender and Studio when a run ends, not anyone else's", async () => {
  const { p, c, calls } = setup();
  const add = (area: string, agent: string) => env.s.db.run("INSERT INTO bridge_locks (bridge, area, project_id, agent, expires_at) VALUES ('roblox',?,?,?,?)", area, p.id, agent, new Date(Date.now() + 600_000).toISOString());
  const held = () => env.s.db.all<{ agent: string }>("SELECT agent FROM bridge_locks ORDER BY agent").map((x) => x.agent);
  const run = c["run"](p.id, "claude", "studio test");
  await until(() => calls.length === 1);
  for (const [area, who] of [["game.A", "claude"], ["game.B", "codex"], ["game.C", "Claude-Worker-1"]]) add(area, who);
  expect(held()).toHaveLength(3);
  calls[0].finish();
  await run;
  expect(held()).toEqual(["Claude-Worker-1", "codex"]);
});

it.each(["file cleanup", "finish log"])("clears running state and refreshes screens despite a %s error", async (failure) => {
  const { p, c, calls } = setup();
  const run = c["run"](p.id, "codex", "status test");
  expect(c.state(p.id).agents.codex.running).toBe(true);
  const topics: string[] = [];
  const listener = (event: { topic: string }) => topics.push(event.topic);
  env.s.events.on("event", listener);
  const remove = fs.rmSync;
  const log = env.s.log.bind(env.s);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    if (failure === "file cleanup") {
      vi.spyOn(fs, "rmSync").mockImplementation((file, opts) => {
        if (file === calls[0].spec.tokenFile) throw new Error("file busy");
        remove(file, opts);
      });
    } else {
      vi.spyOn(env.s, "log").mockImplementation((...args) => {
        if (args[2] === "managed.run.finish") throw new Error("audit unavailable");
        log(...args);
      });
    }
    calls[0].finish();
    const ended = await run.then(() => true, () => false);
    expect(c.state(p.id).agents.codex.running).toBe(false);
    expect(env.s.db.get("SELECT activity_status FROM sessions WHERE managed=1")).toMatchObject({ activity_status: "idle" });
    expect(env.s.db.get("SELECT status FROM managed_runs")).toMatchObject({ status: "succeeded" });
    expect(topics).toEqual(expect.arrayContaining(["managed", "sessions"]));
    expect(ended).toBe(true);
    expect(() => resolveToken(env.s, calls[0].tokenAtStart!)).toThrow();
    expect(error).toHaveBeenCalled();
  } finally {
    env.s.events.off("event", listener);
    vi.restoreAllMocks();
  }
});

describe("managed mode: who gets woken", () => {
  it("a message to Claude wakes only Claude; a message to everyone wakes both", async () => {
    const { p, calls } = setup();
    sendMessage(env.s, p.id, { recipient: "claude", body: "please build x" });
    await tick();
    expect(calls.map((c) => c.spec.agent)).toEqual(["claude"]);
    calls[0].finish();
    await tick();
    sendMessage(env.s, p.id, { body: "both: go" });
    await tick();
    expect(calls.slice(1).map((c) => c.spec.agent).sort()).toEqual(["claude", "codex"]);
  });

  it("never wakes the sender, and skips agents that aren't switched on", async () => {
    const { p, calls } = setup({ claude: true, codex: false });
    const conv = createConversation(env.s, p.id, { title: "T" });
    // Simulate Claude messaging everyone (sender claude): only codex would qualify, but codex is off.
    env.s.db.run("INSERT INTO messages (id, project_id, conversation_id, sender, recipient, kind, body, created_at) VALUES ('m1', ?, ?, 'claude', NULL, 'message', 'hi', ?)", p.id, conv.id, new Date().toISOString());
    env.s.messageStored({ id: "m1", project_id: p.id, conversation_id: conv.id, sender: "claude", sender_session_id: null, recipient: null, kind: "message", body: "hi", metadata: {}, created_at: "", read_by: [], reply_to: null });
    await tick();
    expect(calls).toHaveLength(0);
  });

  it("does nothing when managed mode is off for the project", async () => {
    const { p, calls } = setup();
    updateManagedSettings(env.s, p.id, { enabled: false });
    sendMessage(env.s, p.id, { recipient: "codex", body: "x" });
    await tick();
    expect(calls).toHaveLength(0);
  });
});

describe("managed mode: one run at a time, queue, continuation", () => {
  it("queues a wake-up while running, then runs again, continuing the same CLI conversation", async () => {
    const { p, calls } = setup();
    sendMessage(env.s, p.id, { recipient: "claude", body: "first" });
    await tick();
    sendMessage(env.s, p.id, { recipient: "claude", body: "second" });
    sendMessage(env.s, p.id, { recipient: "claude", body: "third" });
    await tick();
    expect(calls).toHaveLength(1); // still the first run; the others are queued (once)
    calls[0].finish({ cliSession: "abc-123" });
    await until(() => calls.length >= 2);
    expect(calls).toHaveLength(2);
    expect(calls[1].spec.cliSession).toBe("abc-123");
    calls[1].finish();
    await tick();
    expect(calls).toHaveLength(2); // the queue held one wake-up, not two
  });

  it("starts a fresh conversation once if the remembered one no longer exists", async () => {
    const { p, calls } = setup();
    sendMessage(env.s, p.id, { recipient: "claude", body: "a" });
    await tick();
    calls[0].finish({ cliSession: "old-1" });
    await tick();
    sendMessage(env.s, p.id, { recipient: "claude", body: "b" });
    await tick();
    expect(calls[1].spec.cliSession).toBe("old-1");
    calls[1].finish({ ok: false, error: "No conversation found with session ID: old-1" });
    await until(() => calls.length >= 3);
    expect(calls).toHaveLength(3);
    expect(calls[2].spec.cliSession).toBeNull();
  });
});

describe("managed mode: keys", () => {
  it("the run gets a working key for this project only, which stops working after the run", async () => {
    const { p, calls } = setup();
    sendMessage(env.s, p.id, { recipient: "codex", body: "go" });
    await tick();
    const key = calls[0].tokenAtStart!;
    const ctx = resolveToken(env.s, key);
    expect([ctx.projectId, ctx.agentId]).toEqual([p.id, "codex"]);
    expect(env.s.db.get<any>("SELECT managed, label FROM sessions WHERE id = ?", ctx.sessionId)).toEqual({ managed: 1, label: "Managed: Codex" });
    calls[0].finish();
    await tick();
    expect(fs.existsSync(calls[0].spec.tokenFile)).toBe(false);
    expect(() => resolveToken(env.s, key)).toThrow(/Unknown session token/);
    // The key never ends up in the database or the run record.
    expect(JSON.stringify(env.s.db.all("SELECT * FROM managed_runs"))).not.toContain(key);
  });
});

describe("managed mode: safety limits", () => {
  it("emergency stop: no new runs, and running ones are stopped", async () => {
    const { p, c, calls } = setup();
    sendMessage(env.s, p.id, { recipient: "claude", body: "a" });
    await tick();
    expect(c.stopAll()).toBe(1);
    expect(calls[0].stopped).toBe(true);
    await tick();
    env.s.updateSettings({ halted: true });
    sendMessage(env.s, p.id, { recipient: "claude", body: "b" });
    await tick();
    expect(calls).toHaveLength(1);
    expect(env.s.db.get<any>("SELECT status FROM managed_runs").status).toBe("stopped");
  });

  it("unlimited: 0 runs/hour means no cap, 0 minutes means no time limit", async () => {
    const { p, calls } = setup();
    updateManagedSettings(env.s, p.id, { max_runs_per_hour: 0, run_minutes: 0 });
    for (let i = 0; i < 30; i++)
      env.s.db.run("INSERT INTO managed_runs (id, project_id, agent, reason, status, started_at) VALUES (?, ?, 'claude', 'x', 'succeeded', ?)", `u${i}`, p.id, new Date().toISOString());
    sendMessage(env.s, p.id, { recipient: "claude", body: "still go" });
    await until(() => calls.length >= 1);
    expect(calls).toHaveLength(1);
    expect(calls[0].spec.timeoutMs).toBe(0);
  });

  it("an agent at its usage limit isn't woken", async () => {
    const { p, calls } = setup();
    recordUsage(env.s, { agent_id: "codex", source: "manual", limit_reached: true });
    sendMessage(env.s, p.id, { recipient: "codex", body: "go" });
    await tick();
    expect(calls).toHaveLength(0);
  });

  it("pauses an agent after its hourly run cap, with one notification", async () => {
    const { p, c, calls } = setup();
    updateManagedSettings(env.s, p.id, { max_runs_per_hour: 2 });
    for (let i = 0; i < 2; i++)
      env.s.db.run("INSERT INTO managed_runs (id, project_id, agent, reason, status, started_at) VALUES (?, ?, 'claude', 'x', 'succeeded', ?)", `r${i}`, p.id, new Date().toISOString());
    sendMessage(env.s, p.id, { recipient: "claude", body: "a" });
    sendMessage(env.s, p.id, { recipient: "claude", body: "b" });
    await tick();
    expect(calls).toHaveLength(0);
    expect(env.s.listNotifications().filter((n) => /Managed mode paused/.test(n.title))).toHaveLength(1);
    expect(c.state(p.id).agents.claude.paused_reason).toMatch(/hourly limit/);
  });

  it("a usage-limit failure pauses that agent and hands its open work to the other, which then wakes", async () => {
    const { p, calls } = setup();
    // Claude owns an in-progress task.
    const tok = (await import("../src/domains/projects.js")).authorizeSession(env.s, { project_id: p.id, agent_id: "claude" }).token;
    const { callTool } = await import("../src/agentApi.js");
    const t: any = callTool(env.s, tok, "task_create", { title: "build", acceptance_criteria: ["a"] });
    callTool(env.s, tok, "task_claim", { task_id: t.id });
    sendMessage(env.s, p.id, { recipient: "claude", body: "continue" });
    await tick();
    calls[0].finish({ ok: false, limitHit: true, error: "You've hit your usage limit" });
    await until(() => !!env.s.db.get("SELECT 1 FROM handoffs"));
    expect(env.s.db.get<any>("SELECT status FROM managed_runs WHERE agent = 'claude'").status).toBe("limit_reached");
    expect(env.s.db.get<any>("SELECT to_agent, status FROM handoffs")).toEqual({ to_agent: "codex", status: "pending" });
    await until(() => calls.length >= 2);
    expect(calls.map((x) => x.spec.agent)).toEqual(["claude", "codex"]); // the handoff notice woke Codex
  });
});

describe("managed mode: settings and prompt", () => {
  it("validates settings and needs a project folder", () => {
    const p = createProject(env.s, { name: "No folder" });
    expect(() => updateManagedSettings(env.s, p.id, { enabled: true })).toThrow(/folder/);
    const { p: q } = setup();
    expect(() => updateManagedSettings(env.s, q.id, { max_runs_per_hour: -1 })).toThrow();
    expect(() => updateManagedSettings(env.s, q.id, { run_minutes: 181 })).toThrow();
    expect(() => updateManagedSettings(env.s, q.id, { permission: "root" as any })).toThrow();
    expect(() => updateManagedSettings(env.s, q.id, { enabled: false }, { actor: "claude", sessionId: null })).toThrow(/Only the user/);
  });

  it("the instructions name the project and why the agent was started", () => {
    const text = buildPrompt("Sample App", "codex", "a review request arrived from claude");
    expect(text).toContain('"Sample App"');
    expect(text).toContain("a review request arrived from claude");
    expect(text).toMatch(/Don't poll/);
  });
});
