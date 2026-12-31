// Auto fresh starts with a fake CLI: continue while working, start fresh after a finished task or a
// big conversation (checkpoint first, resume pack in), rules once per conversation, folder guard on.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ManagedCoordinator, updateManagedSettings, type RunOutcome, type Runner, type RunSpec } from "../src/managed.js";
import { createProject } from "../src/domains/projects.js";
import { sendMessage } from "../src/domains/messages.js";
import { createTask, claimTask, completeTask } from "../src/domains/tasks.js";
import { FRESH_LIMITS } from "../src/domains/resume.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await tick(20);
}

function setup() {
  const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
  const p = createProject(env.s, { name: "Fresh P", root_path: folder });
  updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: false } });
  const calls: { spec: RunSpec; guard: string | null; finish: (o?: Partial<RunOutcome>) => void }[] = [];
  const runner: Runner = (spec) =>
    new Promise((resolve) => {
      calls.push({
        spec,
        guard: spec.guardSettings && fs.existsSync(spec.guardSettings) ? fs.readFileSync(spec.guardSettings, "utf8") : null,
        finish: (o = {}) => resolve({ ok: true, cliSession: "cli-A", result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 5000, tokensOut: 10, contextTokens: 5000, ...o }),
      });
    });
  const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
  coordinators.push(c);
  return { p, calls, folder };
}
const ses = (pid: string) => env.s.db.get<any>("SELECT id, cli_session, cli_runs, cli_tokens FROM sessions WHERE project_id = ? AND agent_id = 'claude' AND managed = 1", pid);

describe("auto fresh starts", () => {
  it("continues while working; starts fresh after a finished task with a checkpoint and resume pack", async () => {
    const { p, calls, folder } = setup();
    sendMessage(env.s, p.id, { recipient: "claude", body: "build the coin" });
    await until(() => calls.length === 1);
    // First conversation: full rules (no rules file yet), the resume pack, and the folder guard.
    expect(calls[0].spec.cliSession).toBeNull();
    expect(calls[0].spec.prompt).toMatch(/Rule set: Base/);
    expect(calls[0].spec.prompt).toMatch(/This is a fresh conversation/);
    expect(JSON.parse(calls[0].guard!).hooks.PreToolUse[0].matcher).toMatch(/Read\|Write/);
    expect(calls[0].spec.roots).toEqual([folder]);
    calls[0].finish();
    await until(() => ses(p.id)?.cli_session === "cli-A");
    expect(ses(p.id)).toMatchObject({ cli_runs: 1, cli_tokens: 5000 });
    expect(fs.existsSync(calls[0].spec.guardSettings!)).toBe(false); // cleaned up after the run

    // Next wake-up, same task in progress: continue, with a one-line reminder instead of the rules.
    sendMessage(env.s, p.id, { recipient: "claude", body: "and make it gold" });
    await until(() => calls.length === 2);
    expect(calls[1].spec.cliSession).toBe("cli-A");
    expect(calls[1].spec.prompt).not.toMatch(/Rule set: Base/);
    expect(calls[1].spec.prompt).toMatch(/rules you were given at the start of this conversation still apply/);
    // While running, Claude finishes a task.
    const sid = ses(p.id).id;
    const t = createTask(env.s, p.id, { title: "Gold coin", assigned_agent: "claude", acceptance_criteria: ["shiny"] });
    claimTask(env.s, p.id, t.id, { actor: "claude", sessionId: sid, agentId: "claude" });
    completeTask(env.s, p.id, t.id, { summary: "done", criteria_done: [0] }, { actor: "claude", sessionId: sid });
    createTask(env.s, p.id, { title: "Coin spin script", assigned_agent: "claude", acceptance_criteria: ["spins"] });
    calls[1].finish();
    await until(() => ses(p.id)?.cli_runs === 2);

    // A task was finished since: the next wake-up starts fresh, after a checkpoint, with the resume pack.
    sendMessage(env.s, p.id, { recipient: "claude", body: "next one" });
    await until(() => calls.length === 3);
    expect(calls[2].spec.cliSession).toBeNull();
    expect(calls[2].spec.prompt).toMatch(/Your current task: "Coin spin script"/);
    const cp = env.s.db.get<any>("SELECT summary FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC LIMIT 1", p.id);
    expect(cp.summary).toMatch(/Fresh start \(saved by Brimtail\)\. Claude was started in a fresh conversation because it finished a task/);
    calls[2].finish({ cliSession: "cli-B" });
    await until(() => ses(p.id)?.cli_session === "cli-B");
    expect(ses(p.id)).toMatchObject({ cli_runs: 1 });
  });

  it("starts fresh when the conversation gets big, and never when switched off", async () => {
    const { p, calls } = setup();
    sendMessage(env.s, p.id, { recipient: "claude", body: "go" });
    await until(() => calls.length === 1);
    calls[0].finish({ contextTokens: FRESH_LIMITS.tokens.claude + 1 });
    await until(() => ses(p.id)?.cli_session === "cli-A");
    env.s.updateSettings({ auto_fresh_starts: false });
    sendMessage(env.s, p.id, { recipient: "claude", body: "more" });
    await until(() => calls.length === 2);
    expect(calls[1].spec.cliSession).toBe("cli-A"); // switched off: keeps going
    calls[1].finish({ contextTokens: FRESH_LIMITS.tokens.claude + 1 });
    await until(() => ses(p.id)?.cli_runs === 2);
    env.s.updateSettings({ auto_fresh_starts: true });
    sendMessage(env.s, p.id, { recipient: "claude", body: "again" });
    await until(() => calls.length === 3);
    expect(calls[2].spec.cliSession).toBeNull(); // too big: fresh
  });
});
