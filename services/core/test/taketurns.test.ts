// Fix 2: plans that make the agents take turns are warned about, and a waiting review comes before new work.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTask, claimTask, recordReview } from "../src/domains/tasks.js";
import { checkPlan } from "../src/domains/team.js";
import { expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const task = (assigned_agent: "claude" | "codex", depends_on?: number[]) => ({ title: "t", assigned_agent, acceptance_criteria: ["ok"], depends_on });
const waiting = (tasks: ReturnType<typeof task>[]) =>
  checkPlan(env.s, { tasks }).map((c) => c.text).filter((t) => /nothing to do|can't start until|one after another/.test(t));

describe("plans that make agents take turns", () => {
  it("warns about an idle agent, a late start and a long chain", () => {
    expect(waiting([task("claude"), task("claude")])).toEqual([expect.stringMatching(/Codex has nothing to do/)]);
    expect(waiting([task("claude"), task("codex", [0])])).toEqual([expect.stringMatching(/Codex can't start until Claude/)]);
    expect(waiting([task("claude"), task("codex"), task("claude", [1]), task("codex", [2])]).join()).toMatch(/3 of 4 tasks run one after another/);
  });

  it("counts only work when review steps sit in the chain", () => {
    const chain = [task("claude"), { ...task("codex"), reviews: 0 }, task("claude", [1]), task("claude", [2])];
    expect(waiting(chain).join()).toMatch(/3 of 3 tasks run one after another/);
  });

  it("says nothing about work that runs side by side", () => {
    expect(waiting([task("claude"), task("codex"), task("claude", [0]), task("codex", [1])])).toEqual([]);
  });
});

describe("claiming while a review waits", () => {
  it("refuses new work until the review is done, but lets a started task be picked up", () => {
    const x = seedTwoProjects(env.s);
    const claude = { actor: "claude" as const, sessionId: x.aClaudeId, agentId: "claude" as const };
    const codex = { actor: "codex" as const, sessionId: x.aCodexId, agentId: "codex" as const };
    const make = (title: string, agent: "claude" | "codex") => createTask(env.s, x.A.id, { title, assigned_agent: agent, acceptance_criteria: ["ok"] });
    const started = make("started", "claude");
    claimTask(env.s, x.A.id, started.id, claude);
    const theirs = make("theirs", "codex");
    claimTask(env.s, x.A.id, theirs.id, codex);
    recordReview(env.s, x.A.id, theirs.id, { verdict: "requested", notes: "please" }, codex);

    const next = make("next", "claude");
    expect(expectCode(() => claimTask(env.s, x.A.id, next.id, claude), "conflict").message).toMatch(/theirs/);
    claimTask(env.s, x.A.id, started.id, claude);
    recordReview(env.s, x.A.id, theirs.id, { verdict: "changes_requested", notes: "fix it" }, claude);
    expect(claimTask(env.s, x.A.id, next.id, claude).status).toBe("in_progress");
  });
});
