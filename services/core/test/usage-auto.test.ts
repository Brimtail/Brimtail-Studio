// Automatic usage: parsing the tools' real output shapes, recording, telling the other agent, resuming.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { claudeReadingFromStream, parseClaudeRateLimit, parseCodexRateLimits, recordReading } from "../src/usageReaders.js";
import { usageStatus, recordUsage } from "../src/domains/usage.js";
import { createProject, authorizeSession } from "../src/domains/projects.js";
import { createConversation, sendMessage } from "../src/domains/messages.js";
import { ManagedCoordinator, buildPrompt, updateManagedSettings, type Runner } from "../src/managed.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  env.cleanup();
});

// The same shape as the tools' real output (Claude Code 2.1.334, Codex 0.173.0), with made-up times.
const CLAUDE_EVENT = `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1800400000,"rateLimitType":"seven_day","utilization":0.51,"unifiedWindows":{"five_hour":{"utilization":0.71,"resetsAt":1800000000,"status":"allowed"},"seven_day":{"utilization":0.51,"resetsAt":1800400000,"status":"allowed"}}}}`;
const CODEX_RESULT = { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex", primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1800500000 }, secondary: null, rateLimitReachedType: null } };

describe("reading usage from the tools' own output", () => {
  it("Claude: utilization is the fraction USED; we store % LEFT for both windows", () => {
    const r = claudeReadingFromStream(`{"type":"system"}\n${CLAUDE_EVENT}\n{"type":"result","result":"OK"}`)!;
    expect(r).toMatchObject({ percent_remaining: 29, weekly_percent_remaining: 49, limit_reached: false });
    expect(r.reset_at).toBe(new Date(1800000000 * 1000).toISOString());
    expect(parseClaudeRateLimit({ status: "rejected", unifiedWindows: { five_hour: { utilization: 1, status: "rejected" } } })?.limit_reached).toBe(true);
    expect(claudeReadingFromStream('{"type":"result"}')).toBeNull();
  });

  it("Codex: windows are told apart by length (a 7-day window is weekly, a 5-hour one is the short limit)", () => {
    expect(parseCodexRateLimits(CODEX_RESULT)).toMatchObject({ percent_remaining: null, weekly_percent_remaining: 96, limit_reached: false });
    const both = parseCodexRateLimits({ ...CODEX_RESULT, rateLimits: { ...CODEX_RESULT.rateLimits, secondary: { usedPercent: 92, windowDurationMins: 300, resetsAt: 1800000000 } } })!;
    expect([both.percent_remaining, both.weekly_percent_remaining]).toEqual([8, 96]);
    expect(parseCodexRateLimits({ ...CODEX_RESULT, ordinaryUsageAllowed: false })?.limit_reached).toBe(true);
  });

  it("automatic readings are stored, and identical repeats are skipped", () => {
    // Same real event, with its reset times moved into the future so the windows aren't stale.
    const future = Math.floor(Date.now() / 1000) + 3600;
    const r = claudeReadingFromStream(CLAUDE_EVENT.replace(/"resetsAt":\d+/g, `"resetsAt":${future}`));
    expect(recordReading(env.s, "claude", r, "auto")?.percent_remaining).toBe(29);
    expect(recordReading(env.s, "claude", r, "auto")).toBeNull(); // nothing changed
    expect(env.s.db.get<any>("SELECT COUNT(*) n FROM usage_snapshots").n).toBe(1);
  });

  it("a passed reset time makes that window unknown instead of keeping the agent blocked", () => {
    recordUsage(env.s, { agent_id: "claude", source: "adapter", percent_remaining: 0, reset_at: new Date(Date.now() - 60_000).toISOString(), limit_reached: true });
    const u = usageStatus(env.s, "claude");
    expect([u.limit_reached, u.session_percent_remaining, u.level]).toEqual([false, null, "unknown"]);
  });
});

describe("agents tell each other", () => {
  function twoAgentProject() {
    const p = createProject(env.s, { name: "Both" });
    authorizeSession(env.s, { project_id: p.id, agent_id: "claude" });
    authorizeSession(env.s, { project_id: p.id, agent_id: "codex" });
    env.s.db.run("UPDATE sessions SET last_activity_at = ?", new Date().toISOString());
    const conv = createConversation(env.s, p.id, { title: "Joint" });
    sendMessage(env.s, p.id, { conversation_id: conv.id, body: "both: build it" });
    return { p, conv };
  }

  it("when Claude gets low, Codex gets a usage note in their conversation", () => {
    const { conv } = twoAgentProject();
    recordUsage(env.s, { agent_id: "claude", source: "adapter", percent_remaining: 8, weekly_percent_remaining: 60 });
    const note = env.s.db.get<any>("SELECT recipient, kind, body, conversation_id FROM messages WHERE sender = 'system'");
    expect(note).toMatchObject({ recipient: "codex", kind: "progress", conversation_id: conv.id });
    expect(note.body).toMatch(/Claude is running low \(5-hour 8% left/);
  });

  it("running out and coming back are both announced", () => {
    twoAgentProject();
    recordUsage(env.s, { agent_id: "codex", source: "limit_error", limit_reached: true });
    recordUsage(env.s, { agent_id: "codex", source: "adapter", weekly_percent_remaining: 90 });
    const bodies = env.s.db.all<any>("SELECT body FROM messages WHERE sender = 'system' AND recipient = 'claude'").map((m) => m.body);
    expect(bodies.some((b) => /Codex is out of usage/.test(b))).toBe(true);
    expect(bodies.some((b) => /Codex has usage again/.test(b))).toBe(true);
  });

  it("usage notes never wake the other agent, and the agent's own instructions include its usage", async () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "f-"));
    const { p } = twoAgentProject();
    env.s.db.run("UPDATE projects SET root_path = ? WHERE id = ?", folder, p.id);
    updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: true } });
    const calls: string[] = [];
    const runner: Runner = (spec) => new Promise(() => calls.push(spec.agent));
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
    coordinators.push(c);
    recordUsage(env.s, { agent_id: "claude", source: "adapter", percent_remaining: 8 });
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual([]);
    expect(buildPrompt("P", "claude", "x", "5-hour 8% left")).toMatch(/usage right now: 5-hour 8% left\. Your handoff point is 10% left.*handoff to Codex/);
  });
});

describe("automatic resumption", () => {
  it("only when the user turned it on: an agent whose usage came back is woken again", async () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "r-"));
    const p = createProject(env.s, { name: "R", root_path: folder });
    updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: false } });
    const calls: string[] = [];
    const runner: Runner = (spec) => new Promise(() => calls.push(spec.agent));
    const c = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
    coordinators.push(c);
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true });
    recordUsage(env.s, { agent_id: "claude", source: "adapter", percent_remaining: 100 }); // auto_resume off
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual([]);
    env.s.updateSettings({ auto_resume: true });
    recordUsage(env.s, { agent_id: "claude", source: "limit_error", limit_reached: true });
    recordUsage(env.s, { agent_id: "claude", source: "adapter", percent_remaining: 100 });
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual(["claude"]);
  });
});

describe("no duplicate messages", () => {
  it("tools that send their own message say so, and managed instructions forbid repeating them", async () => {
    const { TOOLS } = await import("../src/agentApi.js");
    for (const name of ["agent_request_review", "agent_submit_review", "agent_report_blocker", "handoff_create"])
      expect(TOOLS[name].description).toMatch(/so don't (send|message)/);
    expect(buildPrompt("P", "codex", "x")).toMatch(/Don't send duplicates: agent_request_review, agent_submit_review, handoff_create and agent_report_blocker/);
  });
});
