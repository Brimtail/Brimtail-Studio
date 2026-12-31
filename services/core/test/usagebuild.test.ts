// The rest of the usage build: solo mode, "new messages" in replies, the short capabilities
// summary, lean inbox previews and usage per finished task.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPlan, answerDecision, listDecisions } from "../src/domains/team.js";
import { recordUsage } from "../src/domains/usage.js";
import { usagePerTask } from "../src/domains/analytics.js";
import { updateProject } from "../src/domains/projects.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("solo mode", () => {
  it("when the other agent can't answer, you approve the plan in its place", () => {
    const seed = seedTwoProjects(env.s);
    for (const t of [seed.aClaude, seed.aCodex]) call(env.s, t, "agent_share_capabilities", { strengths: ["x"] });
    // Codex is switched off for this project's automatic runs.
    updateProject(env.s, seed.A.id, { settings: { managed: { enabled: true, agents: { claude: true, codex: false } } } as any });
    const p = call(env.s, seed.aClaude, "plan_propose", { title: "Research skills", tasks: [{ title: "Do it", assigned_agent: "claude", acceptance_criteria: ["done"], skill_area: "research" }] });
    expect(p.status).toBe("needs_user");
    const d = listDecisions(env.s, seed.A.id, { openOnly: true }).find((x) => x.ref_id === p.id)!;
    expect(d.question).toMatch(/Codex can't answer right now \(it's switched off for this project\)/);
    answerDecision(env.s, seed.A.id, d.id, { answer: "Approve this plan" });
    expect(getPlan(env.s, seed.A.id, p.id).status).toBe("agreed");
    // Out of usage counts too.
    updateProject(env.s, seed.A.id, { settings: { managed: { enabled: false } } as any });
    recordUsage(env.s, { agent_id: "codex", source: "manual", percent_remaining: 0, limit_reached: true } as any);
    const p2 = call(env.s, seed.aClaude, "plan_propose", { title: "Second", tasks: [{ title: "More", assigned_agent: "claude", acceptance_criteria: ["done"], skill_area: "research" }] });
    expect(p2.status).toBe("needs_user");
  });
});

describe("lighter replies", () => {
  it("other replies say new_messages; the inbox is lean previews; capabilities are a short summary", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "x".repeat(2000) });
    expect(call(env.s, seed.aClaude, "session_whoami", {}).new_messages).toBe(1);
    const inbox = call(env.s, seed.aClaude, "agent_read_inbox", {});
    const m = inbox.messages[0];
    expect(m.body.length).toBeLessThan(700);
    expect(m.truncated).toBe(true);
    expect(m.conversation_id).toBeUndefined();
    expect(call(env.s, seed.aClaude, "session_whoami", {}).new_messages).toBeUndefined();
    const short = call(env.s, seed.aClaude, "agent_get_capabilities", {});
    expect(Object.keys(short.agents.claude).sort()).toEqual(["abilities", "card_shared", "keeps_getting_wrong", "limits", "strengths", "track_record"]);
    const full = call(env.s, seed.aClaude, "agent_get_capabilities", { full: true });
    expect(JSON.stringify(short).length).toBeLessThan(JSON.stringify(full).length);
  });
});

describe("usage per finished task", () => {
  it("adds up the runs between claiming and finishing, per skill", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Sword VFX", assigned_agent: "codex", acceptance_criteria: ["glows"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    const at = new Date().toISOString();
    env.s.db.run(
      "INSERT INTO managed_runs (id, project_id, agent, session_id, reason, status, started_at, finished_at, tokens_in, tokens_out, tokens_cached) VALUES ('r1', ?, 'codex', ?, 'x', 'succeeded', ?, ?, 4000, 1000, 3000)",
      seed.A.id,
      seed.aCodexId,
      at,
      at,
    );
    call(env.s, seed.aCodex, "task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "trail", what_didnt: "nothing" });
    expect(usagePerTask(env.s, seed.A.id)).toEqual([{ skill: "vfx", tasks: 1, tokens: 2000, cached: 3000, avg_tokens: 2000, avg_cached: 3000, repeats: 0 }]);
  });
});
