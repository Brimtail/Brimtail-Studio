// Pause / Resume, the mid-run notice in tool replies, and live usage readings during a run.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { updateProject } from "../src/domains/projects.js";
import { recordUsage, usageStatus } from "../src/domains/usage.js";
import { pauseOnLaunch } from "../src/domains/pause.js";
import { ManagedCoordinator, updateManagedSettings, type RunOutcome, type Runner } from "../src/managed.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});

const ok = (extra: Partial<RunOutcome> = {}): RunOutcome => ({ ok: true, cliSession: "c", result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, ...extra });
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

function setup(runner: Runner, opts: { pauseGraceMs?: number } = {}) {
  const seed = seedTwoProjects(env.s);
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  updateProject(env.s, seed.A.id, { root_path: folder });
  updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true } });
  const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null, stallIdleMs: 60 * 60_000, ...opts });
  coordinators.push(c);
  return { ...seed, c };
}
const checkpoints = (pid: string) => env.s.db.all<any>("SELECT agent, summary FROM checkpoints WHERE project_id = ? ORDER BY created_at", pid);

describe("Pause / Resume", () => {
  it("while idle: nothing starts, wake-ups are kept, Brimtail saves a checkpoint, and Resume wakes the agent", async () => {
    const runs: string[] = [];
    const { A, c } = setup(async (spec) => (runs.push(`${spec.agent}:${spec.prompt.includes("resumed the studio") ? "resumed" : "normal"}`), ok()));
    c.pause(A.id);
    expect(c.state(A.id).paused_at).not.toBeNull();
    const first = checkpoints(A.id)[0].summary;
    expect(first).toMatch(/^Paused by the user \(saved by Brimtail\)\./);
    expect(first).toMatch(/Claude was idle\. Open tasks: none\. Locked files: none\./);
    expect(first).toMatch(/Codex was idle\./);
    expect(c.wake(A.id, "claude", "a message arrived").action).toBe("skipped");
    expect(c.wake(A.id, "claude", "the user pressed Run now", true).action).toBe("skipped"); // even Run now waits
    await settle();
    expect(runs).toEqual([]);
    c.resume(A.id);
    await settle();
    expect(runs).toEqual(["claude:resumed"]); // only the agent with something waiting; Codex had nothing
    expect(c.state(A.id).paused_at).toBeNull();
  });

  it("mid-run: the agent is told in its tool replies, then stopped after the grace time, and Brimtail saves its checkpoint", async () => {
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    const { A, aClaude, c } = setup(
      (_spec, onStart) =>
        new Promise((resolve) => {
          onStart(() => resolve(ok({ ok: false, stopped: true })));
          started();
        }),
      { pauseGraceMs: 100 },
    );
    c.wake(A.id, "claude", "work");
    await begun;
    expect(call(env.s, aClaude, "session_whoami", {}).studio_notice).toBeUndefined();
    c.pause(A.id);
    expect(checkpoints(A.id)[0].summary).toMatch(/Codex was idle\. .*Claude is finishing the step it's on/);
    expect(call(env.s, aClaude, "session_whoami", {}).studio_notice).toMatch(/The user paused the studio/);
    expect(call(env.s, aClaude, "checkpoint_save", { summary: "halfway" }).studio_notice).toBeUndefined(); // the answer to the notice
    await settle(250);
    expect(c.state(A.id).agents.claude.running).toBe(false); // stopped at the end of the grace time
    // Claude saved its own checkpoint after the pause, so Brimtail didn't add another for it.
    expect(checkpoints(A.id).map((x) => x.agent)).toEqual(["system", "claude"]);
  });

  it("an agent that stops mid-run without saving gets a checkpoint from Brimtail", async () => {
    let finish!: () => void;
    const { A, c } = setup((_spec, onStart) => new Promise((resolve) => ((finish = () => resolve(ok())), onStart(() => resolve(ok({ stopped: true }))))));
    c.wake(A.id, "codex", "work");
    await settle();
    c.pause(A.id);
    finish();
    await settle();
    const last = checkpoints(A.id).at(-1)!;
    expect(last.agent).toBe("system");
    expect(last.summary).toMatch(/Codex finished its run\. Open tasks: none/);
  });
});

describe("starting Brimtail", () => {
  it("pauses every project with managed mode on, so nothing runs until you press Resume", async () => {
    const runs: string[] = [];
    const { A, B, c } = setup(async (spec) => (runs.push(spec.agent), ok()));
    expect(pauseOnLaunch(env.s)).toEqual([A.id]); // B has managed mode off: nothing to pause
    expect(c.state(A.id)).toMatchObject({ paused_reason: "Brimtail was closed" });
    expect(c.state(B.id).paused_at).toBeNull();
    expect(c.wake(A.id, "claude", "the usage reset").action).toBe("skipped");
    await settle();
    expect(runs).toEqual([]);
    expect(pauseOnLaunch(env.s)).toEqual([]); // already paused: left alone
    c.resume(A.id);
    expect(c.state(A.id)).toMatchObject({ paused_at: null, paused_reason: null });
  });
});

describe("usage during a run", () => {
  it("a tool reply tells the agent once its usage is under the handoff point", () => {
    const { aClaude } = setup(async () => ok());
    expect(call(env.s, aClaude, "session_whoami", {}).studio_notice).toBeUndefined();
    recordUsage(env.s, { agent_id: "claude", source: "manual", percent_remaining: 1 });
    expect(call(env.s, aClaude, "session_whoami", {}).studio_notice).toMatch(/under your handoff point \(1% left.*handoff at 10%\).*handoff_create/);
  });

  it("each agent has its own handoff point", () => {
    const { aClaude, aCodex } = setup(async () => ok());
    env.s.updateSettings({ usage_thresholds: { info: 25, prepare_handoff: 2, stop_new_tasks: 1, per_agent: { claude: { info: 60, prepare_handoff: 50, stop_new_tasks: 5 }, codex: { info: 25, prepare_handoff: 2, stop_new_tasks: 1 } } } });
    recordUsage(env.s, { agent_id: "claude", source: "manual", percent_remaining: 40 });
    recordUsage(env.s, { agent_id: "codex", source: "manual", percent_remaining: 40 });
    expect(usageStatus(env.s, "claude").level).toBe("prepare_handoff");
    expect(usageStatus(env.s, "codex").level).toBe("ok");
    expect(call(env.s, aClaude, "session_whoami", {}).studio_notice).toMatch(/handoff at 50%/);
    expect(call(env.s, aCodex, "session_whoami", {}).studio_notice).toBeUndefined();
  });

  it("Claude's readings are recorded as they arrive, not only at the end of the run", async () => {
    const seen: (number | null)[] = [];
    const { A, c } = setup(async (spec) => {
      spec.onUsage?.({ percent_remaining: 40, weekly_percent_remaining: null, reset_at: null, weekly_reset_at: null } as any);
      seen.push(usageStatus(env.s, "claude").percent_remaining);
      return ok();
    });
    c.wake(A.id, "claude", "work");
    await settle();
    expect(seen).toEqual([40]);
  });
});
