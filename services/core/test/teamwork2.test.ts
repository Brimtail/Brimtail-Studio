// Abilities, the plan check, the work order, "can you try?" and escalation to the user, concept
// approval, read receipts, "started working", replies in threads, unsent final replies, your own
// tools, and Open in VS Code.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { agentAbilities } from "../src/abilities.js";
import { updateProject } from "../src/domains/projects.js";
import { createConversation, sendMessage } from "../src/domains/messages.js";
import { getTask, listTasks } from "../src/domains/tasks.js";
import * as team from "../src/domains/team.js";
import { openInVsCode } from "../src/domains/vscode.js";
import { claudeArgs, codexArgs, ManagedCoordinator, updateManagedSettings, type RunOutcome, type RunSpec } from "../src/managed.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const coordinators: ManagedCoordinator[] = [];
let home: string;
const savedHome = process.env.BRIMTAIL_AGENT_HOME;
beforeEach(() => {
  env = makeStudio();
  // A scratch "home" where Codex has an image-generation skill and a Blender MCP server.
  home = fs.mkdtempSync(path.join(env.dir, "home-"));
  const skill = path.join(home, ".codex", "skills", ".system", "imagegen");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), '---\nname: "imagegen"\ndescription: "Generate or edit raster images such as illustrations, textures and sprites."\n---\n');
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), "[mcp_servers.blender]\ncommand = \"uvx\"\n");
  process.env.BRIMTAIL_AGENT_HOME = home;
});
afterEach(() => {
  for (const c of coordinators.splice(0)) c.dispose();
  process.env.BRIMTAIL_AGENT_HOME = savedHome;
  env.cleanup();
});

const cards = (seed: ReturnType<typeof seedTwoProjects>) => {
  for (const t of [seed.aClaude, seed.aCodex]) call(env.s, t, "agent_share_capabilities", { strengths: ["x"] });
};
const ok = (extra: Partial<RunOutcome> = {}): RunOutcome => ({ ok: true, cliSession: "c", result: "done", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1, ...extra });

describe("abilities", () => {
  it("are learned from what's installed and what each item says about itself (hidden .system skills included)", () => {
    const ab = agentAbilities(env.s, home);
    const codex = ab.codex.map((x) => x.ability);
    expect(codex).toEqual(expect.arrayContaining(["image_generation", "blender", "3d_modeling"]));
    expect(ab.codex.find((x) => x.ability === "image_generation")!.from[0]).toMatchObject({ kind: "skill", name: "imagegen" });
    expect(ab.claude.map((x) => x.ability)).not.toContain("image_generation");
  });
});

describe("plan check", () => {
  const plan = (who: "claude" | "codex", extra: object = {}) => ({
    title: "Game",
    milestones: [{ name: "Slice", done_when: "one level is playable" }],
    tasks: [{ title: "Concept art", assigned_agent: who, acceptance_criteria: ["approved"], needs: ["image_generation"], deliverable: "3 images", why: "has imagegen", milestone: "Slice", ...extra }],
  });

  it("blocks a task given to the agent without the ability it needs, until it's fixed", () => {
    const seed = seedTwoProjects(env.s);
    cards(seed);
    const p = call(env.s, seed.aClaude, "plan_propose", plan("claude"));
    expect(p.checks.find((c: any) => c.level === "blocking").text).toMatch(/needs image generation: Codex has it \(imagegen\) and Claude doesn't/);
    expectCode(() => call(env.s, seed.aCodex, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "ok" }), "conflict");
    call(env.s, seed.aCodex, "plan_respond", { plan_id: p.id, verdict: "request_changes", notes: "give it to me" });
    const fixed = call(env.s, seed.aClaude, "plan_propose", { ...plan("codex"), supersedes: p.id });
    expect(fixed.checks.filter((c: any) => c.level === "blocking")).toEqual([]);
    call(env.s, seed.aCodex, "plan_respond", { plan_id: fixed.id, verdict: "agree", notes: "ok" });
    const t = listTasks(env.s, seed.A.id, {}).find((x) => x.title === "Concept art")!;
    expect(t).toMatchObject({ assigned_agent: "codex", milestone: "Slice" });
    expect(t.description).toMatch(/Needs: image generation/);
  });

  it("asks you first when a plan installs or downloads something", () => {
    const seed = seedTwoProjects(env.s);
    cards(seed);
    const p = call(env.s, seed.aClaude, "plan_propose", plan("codex", { installs: ["Rojo"] }));
    call(env.s, seed.aCodex, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "ok" });
    expect(team.getPlan(env.s, seed.A.id, p.id).status).toBe("needs_user");
    const d = team.listDecisions(env.s, seed.A.id, { openOnly: true })[0];
    expect(d.question).toMatch(/installs or downloads: Rojo/);
  });
});

describe("work order", () => {
  it("lists the current task first, then reviews waiting, then next tasks", () => {
    const seed = seedTwoProjects(env.s);
    const cur = call(env.s, seed.aClaude, "task_create", { title: "Current", assigned_agent: "claude", acceptance_criteria: ["a"] });
    call(env.s, seed.aClaude, "task_create", { title: "Next", assigned_agent: "claude", acceptance_criteria: ["a"] });
    const theirs = call(env.s, seed.aCodex, "task_create", { title: "Codex work", assigned_agent: "codex", acceptance_criteria: ["a"] });
    call(env.s, seed.aClaude, "task_claim", { task_id: cur.id });
    call(env.s, seed.aCodex, "task_claim", { task_id: theirs.id });
    call(env.s, seed.aCodex, "task_update", { task_id: theirs.id, acceptance_criteria: [{ text: "a", done: true }] });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: theirs.id, summary: "ready" });
    const q = call(env.s, seed.aClaude, "task_get_queue") as any[];
    expect(q.map((t) => [t.title, t.step])).toEqual([
      ["Current", "1_finish_current"],
      ["Codex work", "2_review"],
      ["Next", "3_next"],
    ]);
  });
});

describe("can you try? and Needs your input", () => {
  it("passes a step to the other agent with notes, then to you once both have tried; your answer is acted on", () => {
    const seed = seedTwoProjects(env.s);
    const walk = call(env.s, seed.aCodex, "task_create", { title: "Walk cycle", assigned_agent: "codex", acceptance_criteria: ["no sliding"] });
    const after = call(env.s, seed.aCodex, "task_create", { title: "Attack anim", assigned_agent: "claude", acceptance_criteria: ["a"], depends_on: [walk.id] });
    call(env.s, seed.aCodex, "task_claim", { task_id: walk.id });
    const r1 = call(env.s, seed.aCodex, "task_ask_for_help", { task_id: walk.id, tried: "IK and root motion", problem: "feet slide" });
    expect(r1.handed_to).toBe("claude");
    expect(getTask(env.s, seed.A.id, walk.id).assigned_agent).toBe("claude");
    const told = env.s.db.get<any>("SELECT body FROM messages WHERE recipient = 'claude' AND json_extract(metadata, '$.help_request') = 1");
    expect(told.body).toMatch(/Tried: IK and root motion Still wrong: feet slide/);
    // Claude can't either: it comes to you, and the step waits.
    call(env.s, seed.aClaude, "task_claim", { task_id: walk.id });
    const r2 = call(env.s, seed.aClaude, "task_ask_for_help", { task_id: walk.id, tried: "baked curves", problem: "still slides" });
    expect(r2.escalated_to_user).toBe(true);
    expect(getTask(env.s, seed.A.id, walk.id).status).toBe("blocked");
    const d = team.getDecision(env.s, seed.A.id, r2.decision_id);
    expect(d).toMatchObject({ kind: "needs_input", ref_id: walk.id });
    expect(d.context).toMatch(/Codex tried: IK and root motion[\s\S]*Claude tried: baked curves/);
    // You skip it: what depended on it can go ahead.
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "Skip it" });
    expect(getTask(env.s, seed.A.id, walk.id).status).toBe("cancelled");
    expect(env.s.db.get<any>("SELECT body FROM messages WHERE json_extract(metadata, '$.unblocked_by') = ?", walk.id).body).toMatch(/"Attack anim".*is ready/);
    call(env.s, seed.aClaude, "task_claim", { task_id: after.id }); // no longer held up
  });

  it("Try again sends it back to the agent with your notes", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Rig", assigned_agent: "codex", acceptance_criteria: ["a"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "task_ask_for_help", { task_id: t.id, tried: "x", problem: "y" });
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    const r = call(env.s, seed.aClaude, "task_ask_for_help", { task_id: t.id, tried: "z", problem: "w" });
    team.answerDecision(env.s, seed.A.id, r.decision_id, { answer: "Try again", notes: "use the reference rig" });
    expect(getTask(env.s, seed.A.id, t.id)).toMatchObject({ status: "assigned", assigned_agent: "claude" });
    expect(env.s.db.get<any>("SELECT body FROM messages WHERE recipient = 'claude' ORDER BY rowid DESC LIMIT 1").body).toMatch(/Notes: use the reference rig/);
  });
});

describe("concept approval", () => {
  it("shows you the images, and tells the agent your answer", () => {
    const seed = seedTwoProjects(env.s);
    const art = call(env.s, seed.aCodex, "artifact_share", { title: "Mob concept", kind: "mockup", content: "img", filename: "mob.txt", needs_review: false });
    const d = call(env.s, seed.aCodex, "concept_request_approval", { title: "Mob look", artifact_ids: [art.id] });
    expect(d).toMatchObject({ kind: "concept_approval", attachments: [art.id] });
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "Try again", notes: "rounder, greener" });
    expect(env.s.db.get<any>("SELECT body FROM messages WHERE recipient = 'codex' ORDER BY rowid DESC LIMIT 1").body).toMatch(/wants changes.*rounder, greener.*ask again/);
    const d2 = call(env.s, seed.aCodex, "concept_request_approval", { title: "Mob look", artifact_ids: [art.id] });
    team.answerDecision(env.s, seed.A.id, d2.id, { answer: "Looks good" });
    expect(env.s.db.get<any>("SELECT body FROM messages WHERE recipient = 'codex' ORDER BY rowid DESC LIMIT 1").body).toMatch(/approved the look.*Go ahead/);
  });
});

describe("chat", () => {
  it("an agent answers a message sent to it alone in that message's thread", () => {
    const seed = seedTwoProjects(env.s);
    const conv = createConversation(env.s, seed.A.id, { title: "Test 4" });
    const asked = sendMessage(env.s, seed.A.id, { conversation_id: conv.id, recipient: "claude", body: "write me a plan" });
    const reply = call(env.s, seed.aClaude, "agent_send_message", { recipient: "user", body: "here it is" });
    expect(reply).toMatchObject({ reply_to: asked.id, conversation_id: conv.id });
    // Only the first answer goes in the thread automatically.
    expect(call(env.s, seed.aClaude, "agent_send_message", { recipient: "user", body: "another" }).reply_to).toBeNull();
  });

  it("an old message sent to the agent alone isn't used once you've written to it since, even in another chat", () => {
    const seed = seedTwoProjects(env.s);
    const old = createConversation(env.s, seed.A.id, { title: "Test 2" });
    sendMessage(env.s, seed.A.id, { conversation_id: old.id, recipient: "claude", body: "what is your usage" });
    const now = createConversation(env.s, seed.A.id, { title: "Test 5" });
    sendMessage(env.s, seed.A.id, { conversation_id: now.id, body: "make a pet rock page" }); // to everyone, newer
    const summary = call(env.s, seed.aClaude, "agent_send_message", { recipient: "user", body: "done" });
    expect(summary).toMatchObject({ reply_to: null, conversation_id: now.id });
  });

  it("agents and Brimtail post only in the chat you last wrote in", () => {
    const seed = seedTwoProjects(env.s);
    const yours = createConversation(env.s, seed.A.id, { title: "Mine" });
    const unused = createConversation(env.s, seed.A.id, { title: "Never used" });
    const older = createConversation(env.s, seed.A.id, { title: "Older" });
    sendMessage(env.s, seed.A.id, { conversation_id: older.id, body: "old job" });
    sendMessage(env.s, seed.A.id, { conversation_id: yours.id, body: "new job" }); // you're here now
    expect(call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "x", conversation_id: unused.id }).conversation_id).toBe(yours.id);
    expect(call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "y" }).conversation_id).toBe(yours.id);
    // An old chat isn't reachable, even one you used before...
    expect(call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "z", conversation_id: older.id }).conversation_id).toBe(yours.id);
    // ...and Brimtail's own notices follow you too.
    expect(sendMessage(env.s, seed.A.id, { recipient: "claude", body: "task ready", metadata: { task_id: "x" } }, { actor: "system", sessionId: null }).conversation_id).toBe(yours.id);
    // Write in the old chat again and it becomes the current one.
    sendMessage(env.s, seed.A.id, { conversation_id: older.id, body: "back here" });
    expect(call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "w" }).conversation_id).toBe(older.id);
  });

  it("opening a message counts as reading it", () => {
    const seed = seedTwoProjects(env.s);
    const m = sendMessage(env.s, seed.A.id, { recipient: "codex", body: "hi" });
    call(env.s, seed.aCodex, "message_get", { message_id: m.id });
    expect(env.s.db.get("SELECT 1 FROM message_reads WHERE message_id = ? AND reader = 'codex'", m.id)).toBeTruthy();
  });

  it("shows when an agent starts working, and posts a long final reply that was never sent", async () => {
    const seed = seedTwoProjects(env.s);
    const folder = fs.mkdtempSync(path.join(env.dir, "p-"));
    updateProject(env.s, seed.A.id, { root_path: folder });
    updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true } });
    const long = "Here is the full example plan. ".repeat(20);
    const c = new ManagedCoordinator(env.s, async () => ok({ result: long }), { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null });
    coordinators.push(c);
    c.wake(seed.A.id, "claude", "a message arrived from the user");
    await new Promise((r) => setTimeout(r, 80));
    expect(env.s.db.get<any>("SELECT body FROM messages WHERE json_extract(metadata, '$.activity') = 'run_start'").body).toBe("Claude started working: a message arrived from the user");
    const posted = env.s.db.get<any>("SELECT sender, body FROM messages WHERE json_extract(metadata, '$.from_final_reply') = 1");
    expect(posted).toMatchObject({ sender: "claude", body: long.trim() });
  });
});

describe("your tools", () => {
  it("are cleaned up when saved and given to the chosen agents' runs", () => {
    env.s.updateSettings({
      custom_tools: [
        { name: "figma", command: "npx", args: ["-y", "figma-mcp"], description: "Reads and edits Figma designs.", agents: ["claude"], enabled: true },
        { name: "brimtail-studio", command: "x", args: [], description: "", agents: ["claude"], enabled: true }, // can't replace Brimtail's own
        { name: "bad name!", command: "x", args: [], description: "", agents: ["codex"], enabled: true },
      ] as any,
    });
    const tools = env.s.getSettings().custom_tools;
    expect(tools.map((t) => t.name)).toEqual(["figma"]);
    const base = { agent: "claude", cwd: ".", prompt: "", cliSession: null, tokenFile: "t.token", dataDir: ".", permission: "safe", timeoutMs: 0 } as RunSpec;
    expect(claudeArgs({ ...base, extraMcp: tools }, "m.json", "id")).toContain("mcp__figma");
    expect(codexArgs({ ...base, agent: "codex", extraMcp: tools }).join(" ")).toMatch(/mcp_servers\.figma\.command="npx".*mcp_servers\.figma\.args=\["-y", "figma-mcp"\]/);
    // What it does teaches Brimtail an ability: Claude now has "design".
    expect(agentAbilities(env.s, home).claude.map((x) => x.ability)).toContain("design");
  });
});

describe("Open in VS Code", () => {
  it("only opens things inside the project folder", () => {
    const seed = seedTwoProjects(env.s);
    const folder = fs.mkdtempSync(path.join(env.dir, "p-"));
    updateProject(env.s, seed.A.id, { root_path: folder });
    expectCode(() => openInVsCode(env.s, seed.A.id, "../../outside.txt"), "invalid");
    expectCode(() => openInVsCode(env.s, seed.A.id, "missing.txt"), "invalid");
  });
});
