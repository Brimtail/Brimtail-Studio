// Rule checks: strikes per agent with short reminders, 3 strikes = save + re-read the rules,
// and "leave a lesson before you stop" after changing things.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as rc from "../src/domains/ruleCheck.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("strikes", () => {
  it("each miss is a strike with a reminder; Claude's and Codex's counts are separate", () => {
    const seed = seedTwoProjects(env.s);
    const r1 = call(env.s, seed.aClaude, "memory_create", { title: "notes", content: "x", category: "documentation" });
    expect(r1.rule_reminder).toMatch(/Strike 1\/3: "notes" is too vague/);
    call(env.s, seed.aClaude, "file_lock_acquire", { path: "src/a.lua" }); // no claimed task
    const sum = rc.strikeSummary(env.s, seed.A.id);
    expect(sum.find((x) => x.agent === "claude")!.count).toBe(2); // vague title + no claimed task
    expect(sum.find((x) => x.agent === "codex")!.count).toBe(0);
    // Breaking the same rule again in the same conversation counts again.
    expect(call(env.s, seed.aClaude, "memory_create", { title: "stuff", content: "y", category: "documentation" }).rule_reminder).toMatch(/Strike 3\/3 \("stuff" is too vague/);
    // Following the rules: no reminder.
    call(env.s, seed.aCodex, "memory_search", { query: "sword" });
    const ok = call(env.s, seed.aCodex, "memory_create", { title: "Sword swing has a 0.35 s windup", content: "x", category: "documentation" });
    expect(ok.rule_reminder).toBeUndefined();
  });

  it("3 strikes: other tools pause until the agent saves a checkpoint and re-reads the rules; then it starts from 0", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "memory_create", { title: "notes", content: "x", category: "documentation" });
    call(env.s, seed.aClaude, "memory_create", { title: "stuff", content: "y", category: "documentation" }); // 2 strikes
    const third = call(env.s, seed.aClaude, "file_lock_acquire", { path: "src/a.lua" }); // locked without a claimed task
    expect(third.rule_reminder).toMatch(/Strike 3\/3 .* save a checkpoint \(checkpoint_save\) .* rules_reread/);
    expectCode(() => call(env.s, seed.aClaude, "task_create", { title: "x", acceptance_criteria: ["y"] }), "conflict");
    call(env.s, seed.aClaude, "memory_search", { query: "x" }); // looking is still allowed
    call(env.s, seed.aClaude, "checkpoint_save", { summary: "Was adding the sword; next: hitbox." });
    expectCode(() => call(env.s, seed.aClaude, "task_create", { title: "x", acceptance_criteria: ["y"] }), "conflict");
    const rules = call(env.s, seed.aClaude, "rules_reread", {});
    expect(rules.rules).toMatch(/^Rule set: Base/);
    expect(rc.strikeSummary(env.s, seed.A.id).find((x) => x.agent === "claude")).toMatchObject({ count: 0, needs_checkpoint: 0, needs_rules: 0, total: 3 });
    call(env.s, seed.aClaude, "task_create", { title: "Back to work", acceptance_criteria: ["y"] });
    // Codex was never held up.
    call(env.s, seed.aCodex, "task_create", { title: "Codex work", acceptance_criteria: ["y"] });
  });

  it("a duplicate message and skipping the start of a fresh conversation are strikes", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "Done with the sword" });
    expect(call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "Done with the sword" }).rule_reminder).toMatch(/same message twice/);
    rc.newConversation(env.s, seed.aClaudeId);
    expect(call(env.s, seed.aClaude, "task_create", { title: "Quick fix", acceptance_criteria: ["y"] }).rule_reminder).toMatch(/before loading the project/);
  });
});

describe("leave a lesson before stopping", () => {
  it("a run that only draws the plan's board, or saves a playbook, is no miss", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "session_start");
    call(env.s, seed.aClaude, "canvas_create", { title: "Bean plan", cards: [{ kind: "note", text: "x" }] });
    expect(call(env.s, seed.aClaude, "agent_report_activity", { status: "idle" }).rule_reminder).toBeUndefined();
    call(env.s, seed.aClaude, "artifact_share", { title: "Log", content: "all fine", kind: "log" });
    call(env.s, seed.aClaude, "playbook_save", { title: "Counting pages", summary: "Keep the count in localStorage, test at 375px" });
    expect(call(env.s, seed.aClaude, "agent_report_activity", { status: "idle" }).rule_reminder).toBeUndefined();
    expect(rc.strikeSummary(env.s, seed.A.id).find((x) => x.agent === "claude")?.count ?? 0).toBe(0);
  });
  it("asks once; a lesson or memory clears it; stopping anyway is a strike", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Coin model", assigned_agent: "codex", acceptance_criteria: ["y"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "coin.blend" });
    expectCode(() => call(env.s, seed.aCodex, "agent_report_activity", { status: "idle" }), "conflict");
    call(env.s, seed.aCodex, "lesson_record", { title: "Gold looks washed out under default light", text: "Use a warmer HDRI for previews." });
    expect(call(env.s, seed.aCodex, "agent_report_activity", { status: "idle" })).toEqual({ ok: true });
    // Changing something again and stopping twice without a lesson: the second stop is allowed with a strike.
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "coin2.blend" });
    expectCode(() => call(env.s, seed.aCodex, "agent_report_activity", { status: "idle" }), "conflict");
    expect(call(env.s, seed.aCodex, "agent_report_activity", { status: "idle" }).rule_reminder).toMatch(/stopped without this: You changed things but left nothing to learn from/);
    // Only looking around: no question.
    call(env.s, seed.aClaude, "memory_search", { query: "coin" });
    expect(call(env.s, seed.aClaude, "agent_report_activity", { status: "idle" })).toEqual({ ok: true });
  });
});
