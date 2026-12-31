// The pause strike, the turn limit and the "no README" request.
import { afterEach, beforeEach, expect, it } from "vitest";
import { userSaidNoReadme } from "../src/domains/duties.js";
import { sendMessage } from "../src/domains/messages.js";
import { setPaused } from "../src/domains/pause.js";
import { resolveToken } from "../src/domains/projects.js";
import { endOfRun } from "../src/domains/ruleCheck.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let seed: ReturnType<typeof seedTwoProjects>;
beforeEach(() => {
  env = makeStudio();
  seed = seedTwoProjects(env.s);
});
afterEach(() => env.cleanup());

it("pausing isn't the agent's fault, but what's missing is still checked after Resume", () => {
  const ctx = { projectId: seed.A.id, agentId: "claude" as const, sessionId: resolveToken(env.s, seed.aClaude).sessionId };
  call(env.s, seed.aClaude, "file_lock_acquire", { path: "a.md" });
  setPaused(env.s, seed.A.id, true);
  expect(endOfRun(env.s, ctx)).toEqual([]);
  setPaused(env.s, seed.A.id, false);
  expect(endOfRun(env.s, ctx).join()).toMatch(/left nothing to learn/);
});

it("the chat's turn limit never refuses a verdict that was saved", () => {
  env.s.updateSettings({ default_max_turns: 1 });
  const t = call(env.s, seed.aClaude, "task_create", { title: "Guide", description: "x", acceptance_criteria: ["done"], assigned_agent: "claude" });
  call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
  call(env.s, seed.aClaude, "agent_send_message", { body: "hello" });
  call(env.s, seed.aClaude, "task_self_assess", { task_id: t.id, rating: 7 });
  call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "ready", what_worked: "a", what_didnt: "b" });
  expect(call(env.s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "read it all" })).toBeTruthy();
  expect(env.s.db.all<any>("SELECT kind FROM messages WHERE sender IN ('claude','codex') ORDER BY rowid").map((m) => m.kind)).toEqual(["message", "review_request", "review_result"]);
  // Ordinary chat still stops there.
  expectCode(() => call(env.s, seed.aCodex, "agent_send_message", { body: "one more" }), "limit");
});

it("no README when the user didn't want one", () => {
  const says = (body: string) => sendMessage(env.s, seed.A.id, { recipient: "claude", body });
  const no = () => userSaidNoReadme(env.s, { project_id: seed.A.id, created_at: new Date(Date.now() + 1000).toISOString() });
  says("Write two guides. Don't start until I say so.");
  expect(no()).toBe(false);
  says("Make two tasks, coffee and tea. No other tasks.");
  expect(no()).toBe(true);
  says("Actually, add a README too");
  expect(no()).toBe(false);
  says("don’t make a readme after all");
  expect(no()).toBe(true);
});
