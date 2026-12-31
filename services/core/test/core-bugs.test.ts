// The weekly limit, scheduled messages, rereading the inbox, expired locks.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJob, runJob } from "../src/domains/jobs.js";
import { acquireLock, releaseLock } from "../src/domains/locks.js";
import { createConversation, currentConversation, inbox, sendMessage } from "../src/domains/messages.js";
import { recordUsage, usageStatus } from "../src/domains/usage.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let seed: ReturnType<typeof seedTwoProjects>;
beforeEach(() => {
  env = makeStudio();
  seed = seedTwoProjects(env.s);
});
afterEach(() => env.cleanup());

const past = new Date(Date.now() - 60_000).toISOString();
const future = new Date(Date.now() + 3_600_000).toISOString();

describe("usage limit", () => {
  const report = (five: number, weekly: number, reset: string, weeklyReset: string) => {
    recordUsage(env.s, { agent_id: "claude", source: "manual", percent_remaining: five, weekly_percent_remaining: weekly, reset_at: reset, weekly_reset_at: weeklyReset, limit_reached: true, quiet: true });
    return usageStatus(env.s, "claude").limit_reached;
  };
  it("stays reached when only the window that isn't used up resets", () => {
    expect(report(40, 0, past, future)).toBe(true);
    expect(report(0, 40, future, past)).toBe(true);
  });
  it("lifts when the used-up window resets", () => {
    expect(report(0, 40, past, future)).toBe(false);
    expect(report(40, 0, future, past)).toBe(false);
    expect(report(0, 0, past, future)).toBe(true);
  });
});

it("a scheduled message stays in the current chat", async () => {
  const pid = seed.A.id;
  const chat = createConversation(env.s, pid, { title: "Work" });
  sendMessage(env.s, pid, { conversation_id: chat.id, body: "hello" });
  const job = createJob(env.s, pid, { kind: "agent_prompt", name: "Daily", agent: "claude", prompt: "check", every_minutes: 60 });
  await runJob(env.s, pid, job.id);
  expect(currentConversation(env.s, pid)?.id).toBe(chat.id);
  expect(inbox(env.s, pid, "claude").at(-1)?.conversation_id).toBe(chat.id);
});

it("rereading the inbox gives the newest messages; unread ones still come oldest first", () => {
  const pid = seed.A.id;
  for (const n of [1, 2, 3, 4]) sendMessage(env.s, pid, { recipient: "claude", body: `m${n}` });
  expect(inbox(env.s, pid, "claude", { limit: 2 }).map((m) => m.body)).toEqual(["m3", "m4"]);
  expect(inbox(env.s, pid, "claude", { limit: 2, unreadOnly: true }).map((m) => m.body)).toEqual(["m1", "m2"]);
});

it("the other agent can release an expired lock, but not a live one", () => {
  const pid = seed.A.id;
  const codex = { actor: "codex" as const, sessionId: seed.aCodexId };
  const claude = { actor: "claude" as const, sessionId: seed.aClaudeId };
  acquireLock(env.s, pid, { path: "a.ts" }, codex);
  expect(() => releaseLock(env.s, pid, "a.ts", claude)).toThrow(/locked by codex/);
  env.s.db.run("UPDATE file_locks SET expires_at = ?", past);
  expect(releaseLock(env.s, pid, "a.ts", claude)).toEqual({ released: false });
  expect(acquireLock(env.s, pid, { path: "a.ts" }, claude).agent).toBe("claude");
});
