// Phase 2: teamwork. Skill cards, plan agreement, structured reviews, stale approvals,
// decisions for the user, evidence-based scorecards, and the per-project rules file.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildPrompt } from "../src/managed.js";
import { getProject, updateProject } from "../src/domains/projects.js";
import { Studio } from "../src/studio.js";
import { cancelTask, completeTask, getTask, listTasks } from "../src/domains/tasks.js";
import * as team from "../src/domains/team.js";
import { removeRulesFiles, writeRulesFiles, RULES_BEGIN } from "../src/rulesFile.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const lastMsg = () => env.s.db.get<any>("SELECT * FROM messages ORDER BY created_at DESC, rowid DESC LIMIT 1");
const planTasks = [
  { title: "Build the API", assigned_agent: "codex", acceptance_criteria: ["endpoints work"], skill_area: "backend" },
  { title: "Build the UI", assigned_agent: "claude", acceptance_criteria: ["page renders"], skill_area: "frontend", depends_on: [0] },
];

describe("skill cards", () => {
  it("each agent shares its own card; both cards and both track records are visible", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aCodex, "agent_share_capabilities", { tools: [{ name: "image_gen", kind: "tool", description: "makes images" }], limitations: ["no browser"] });
    const view = call(env.s, seed.aClaude, "agent_get_capabilities", { full: true });
    expect(view.agents.codex.capabilities.tools[0].name).toBe("image_gen");
    expect(view.agents.claude.capabilities).toBeNull();
    expect(view.agents.claude.capabilities_note).toMatch(/Not shared yet/);
    expect(view.how_scores_work).toMatch(/starts at 100/);
    // Isolation: project B's Claude doesn't see project A's cards.
    expect(call(env.s, seed.bClaude, "agent_get_capabilities", { full: true }).agents.codex.capabilities).toBeNull();
  });
});

/** Both agents share a skill card first (Brimtail requires it before planning). */
function seedWithCards() {
  const seed = seedTwoProjects(env.s);
  for (const t of [seed.aClaude, seed.aCodex]) call(env.s, t, "agent_share_capabilities", { strengths: ["testing"] });
  return seed;
}

describe("plans: tasks are created only when both agents agree", () => {
  it("propose → the other agent is messaged → agree → tasks with skills and dependencies", () => {
    const seed = seedWithCards();
    const p = call(env.s, seed.aClaude, "plan_propose", { title: "Converter", approach: "split API/UI", roles: { claude: "UI", codex: "API" }, tasks: planTasks });
    expect(lastMsg()).toMatchObject({ recipient: "codex", kind: "plan" });
    expect(listTasks(env.s, seed.A.id, {})).toHaveLength(0);
    expectCode(() => call(env.s, seed.aClaude, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "self" }), "forbidden");
    const done = call(env.s, seed.aCodex, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "good split" });
    expect(done.status).toBe("agreed");
    const [api, ui] = done.created_task_ids.map((id: string) => getTask(env.s, seed.A.id, id));
    expect([api.assigned_agent, api.skill_area, ui.assigned_agent, ui.skill_area]).toEqual(["codex", "backend", "claude", "frontend"]);
    expect(ui.depends_on).toEqual([api.id]);
    expect(lastMsg()).toMatchObject({ recipient: null, kind: "task_assignment" });
  });

  it("request changes → revised plan is round 2; too many rounds goes to the user, who can approve it", () => {
    const seed = seedWithCards();
    team.updateCollabSettings(env.s, seed.A.id, { max_planning_rounds: 2 });
    let p = call(env.s, seed.aClaude, "plan_propose", { title: "V1", tasks: planTasks });
    call(env.s, seed.aCodex, "plan_respond", { plan_id: p.id, verdict: "request_changes", notes: "I want the UI" });
    expect(lastMsg()).toMatchObject({ recipient: "claude", kind: "plan" });
    p = call(env.s, seed.aClaude, "plan_propose", { title: "V2", tasks: planTasks, supersedes: p.id });
    expect(p.round).toBe(2);
    call(env.s, seed.aCodex, "plan_respond", { plan_id: p.id, verdict: "request_changes", notes: "still no" });
    p = call(env.s, seed.aClaude, "plan_propose", { title: "V3", tasks: planTasks, supersedes: p.id });
    expect(p.status).toBe("needs_user");
    const d = team.listDecisions(env.s, seed.A.id, { openOnly: true })[0];
    expect(d).toMatchObject({ kind: "disagreement", ref_type: "plan", ref_id: p.id });
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "Approve this plan", notes: "go with Claude's version" });
    expect(team.getPlan(env.s, seed.A.id, p.id).status).toBe("agreed");
    expect(listTasks(env.s, seed.A.id, {})).toHaveLength(2);
    // The answer is posted first, then the plan starts (so both land in the same conversation).
    expect(env.s.db.get("SELECT sender, recipient FROM messages WHERE kind = 'decision' AND sender = 'user' ORDER BY rowid DESC LIMIT 1")).toMatchObject({ sender: "user", recipient: null });
  });

  it("with 'approve every plan', an agreed plan waits for the user", () => {
    const seed = seedWithCards();
    team.updateCollabSettings(env.s, seed.A.id, { approval_policy: "approve_plans" });
    const p = call(env.s, seed.aCodex, "plan_propose", { title: "Needs OK", tasks: planTasks });
    expect(call(env.s, seed.aClaude, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "fine" }).status).toBe("needs_user");
    expect(listTasks(env.s, seed.A.id, {})).toHaveLength(0);
    const d = team.listDecisions(env.s, seed.A.id, { openOnly: true })[0];
    expect(d.kind).toBe("plan_approval");
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "Approve this plan" });
    expect(listTasks(env.s, seed.A.id, {})).toHaveLength(2);
  });

  it("a plan needs real tasks with criteria", () => {
    const seed = seedWithCards();
    expectCode(() => call(env.s, seed.aClaude, "plan_propose", { title: "x", tasks: [{ title: "a", assigned_agent: "codex", acceptance_criteria: ["ok"], depends_on: [5] }] }), "invalid");
  });
});

describe("structured reviews", () => {
  function taskUnderReview(seed: ReturnType<typeof seedTwoProjects>, files: string[] = []) {
    const t = call(env.s, seed.aCodex, "task_create", { title: "Parser", assigned_agent: "codex", acceptance_criteria: ["parses"], related_files: files });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "please review the parser", files, criteria_open: [0] });
    return t;
  }

  it("changes need findings; blocking ones must be fixed or disputed before approval", () => {
    const seed = seedTwoProjects(env.s);
    const t = taskUnderReview(seed);
    expectCode(() => call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "no" }), "invalid");
    call(env.s, seed.aClaude, "agent_submit_review", {
      task_id: t.id,
      verdict: "changes_requested",
      notes: "two problems",
      findings: [
        { severity: "blocking", title: "Crashes on empty input", file: "parser.py", proposed_fix: "guard it" },
        { severity: "nit", title: "Naming" },
      ],
    });
    const [blocking, nit] = team.listFindings(env.s, seed.A.id, t.id);
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "re-review please" });
    expectCode(() => call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "ok" }), "conflict");
    expectCode(() => call(env.s, seed.aClaude, "review_respond", { task_id: t.id, responses: [{ finding_id: blocking.id, status: "fixed", response: "x" }] }), "forbidden");
    expectCode(() => call(env.s, seed.aCodex, "review_respond", { task_id: t.id, responses: [{ finding_id: nit.id, status: "disputed", response: " " }] }), "invalid");
    call(env.s, seed.aCodex, "review_respond", { task_id: t.id, responses: [{ finding_id: blocking.id, status: "fixed", response: "added a guard + test" }, { finding_id: nit.id, status: "disputed", response: "matches the codebase" }] });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "verified" });
    expect(team.listFindings(env.s, seed.A.id, t.id).map((f) => f.status)).toEqual(["resolved", "resolved"]);
  });

  function reviewCycle(limit = 3) {
    const seed = seedTwoProjects(env.s);
    const project = seed.A.id;
    team.updateCollabSettings(env.s, project, { max_review_rounds: limit });
    const { id } = taskUnderReview(seed);
    const ask = (title = "Missing range check", file = "parser.ts", severity = "minor") =>
      call(env.s, seed.aClaude, "agent_submit_review", { task_id: id, verdict: "changes_requested", notes: "Check negative values", findings: [{ severity, title, file, proposed_fix: "Reject negatives" }] });
    const reply = (status: "fixed" | "disputed") => {
      const f = team.listFindings(env.s, project, id).filter(f => f.status === "open").at(-1)!;
      call(env.s, seed.aCodex, "review_respond", { task_id: id, responses: [{ finding_id: f.id, status, response: status === "fixed" ? "Added check" : "The caller checks first" }] });
    };
    const approve = () => call(env.s, seed.aClaude, "agent_submit_review", { task_id: id, verdict: "approved", notes: "verified" });
    const open = () => team.listDecisions(env.s, project, { openOnly: true }).filter(d => d.kind === "review_deadlock");
    const alerts = () => env.s.db.all("SELECT * FROM notifications WHERE category='approval_required' AND read=0 AND title LIKE 'Decision needed:%'");
    return { seed, project, id, ask, reply, approve, open, alerts };
  }

  it("asks about a repeated dispute, then clears the question and alert on approval after three rounds", () => {
    const r = reviewCycle();
    r.ask(); r.reply("disputed"); r.ask(); r.reply("disputed");
    expect(r.open()).toHaveLength(0);
    r.ask();
    expect(r.open()).toHaveLength(1);
    const [d] = r.open();
    expect(d.question).toContain("Missing range check");
    expect(d.context).toMatch(/Claude.*Reject negatives/s);
    expect(d.context).toMatch(/Codex.*caller checks first/s);
    expect(d.options.every(o => o.description)).toBe(true);
    expect(r.alerts()).toHaveLength(1);
    r.approve();
    expect(r.open()).toHaveLength(0);
    expect(r.alerts()).toHaveLength(0);
    expect(() => team.answerDecision(env.s, r.project, d.id, { answer: "accept" })).toThrow(/settled/i);
  });

  it("keeps going on fresh fixes until the long review cap and asks only once", () => {
    const r = reviewCycle(2);
    for (let i = 0; i < 5; i++) { r.ask("Issue " + i); r.reply("fixed"); }
    expect(r.open()).toHaveLength(0);
    r.ask("Sixth issue"); r.ask("Seventh issue");
    expect(r.open()).toHaveLength(1);
    expect(r.open()[0].question).toContain("6");
  });

  it("accepts a disputed blocker and tells the reviewer which task to approve", () => {
    const r = reviewCycle(2);
    r.ask(); r.reply("disputed"); r.ask(undefined, undefined, "blocking");
    const [d] = r.open();
    team.answerDecision(env.s, r.project, d.id, { answer: d.options[0].label });
    expect(() => r.approve()).not.toThrow();
    const msg = env.s.db.get<any>("SELECT body FROM messages WHERE json_extract(metadata, '$.decision_id') = ?", d.id);
    expect(msg.body).toContain(r.id);
    expect(msg.body).toMatch(/Claude.*approve/);
  });

  it("keeps unrelated blocking findings open after accepting one issue", () => {
    const r = reviewCycle(2);
    r.ask(); r.reply("disputed"); r.ask(undefined, undefined, "blocking");
    const [d] = r.open();
    r.ask("Different issue", "second.ts", "blocking");
    team.answerDecision(env.s, r.project, d.id, { answer: d.options[0].label });
    expect(team.listFindings(env.s, r.project, r.id).filter(f => f.status === "open").map(f => f.title)).toEqual(["Different issue"]);
    expect(() => r.approve()).toThrow(/Different issue/);
  });

  it("resets the long review count and directs the author after an answer", () => {
    const r = reviewCycle(1);
    r.ask("One"); r.ask("Two"); r.ask("Three");
    const [d] = r.open();
    team.answerDecision(env.s, r.project, d.id, { answer: d.options[1].label });
    r.ask("Four");
    expect(r.open()).toHaveLength(0);
    const msg = env.s.db.get<any>("SELECT body FROM messages WHERE json_extract(metadata, '$.decision_id') = ?", d.id);
    expect(msg.body).toContain(r.id);
    expect(msg.body).toMatch(/Codex.*review/);
  });

  it("ignores fixed repeats and an unrelated older dispute in another file", () => {
    const r = reviewCycle(2);
    r.ask(); r.reply("disputed"); r.ask(undefined, "other.ts"); r.reply("fixed"); r.ask(undefined, "other.ts");
    expect(r.open()).toHaveLength(0);
  });

  it.each(["complete", "cancel", "startup"])("cleans up on %s and ignores stale answers", mode => {
    const r = reviewCycle(2);
    r.ask(); r.reply("disputed"); r.ask();
    const [d] = r.open();
    expect(d).toBeDefined();
    if (mode === "complete") completeTask(env.s, r.project, r.id, { criteria_done: [0] });
    else if (mode === "cancel") cancelTask(env.s, r.project, r.id, "Stopped");
    else {
      env.s.db.run("UPDATE tasks SET status='completed' WHERE id=?", r.id);
      expect(() => team.answerDecision(env.s, r.project, d.id, { answer: "accept" })).toThrow(/settled/i);
      expect(r.open()).toHaveLength(1);
      new Studio(env.s.db, env.dir);
    }
    expect(r.open()).toHaveLength(0);
    expect(r.alerts()).toHaveLength(0);
    expect(() => team.answerDecision(env.s, r.project, d.id, { answer: "accept" })).toThrow(/settled/i);
    expect(team.getDecision(env.s, r.project, d.id).status).toBe("cancelled");
  });

  it("startup clears an old approved review but preserves a live question and its shared alert", () => {
    const r = reviewCycle(2);
    const other = taskUnderReview(r.seed);
    r.ask(); r.reply("disputed"); r.ask();
    const [live] = r.open();
    // Simulate the old version leaving a question behind on an approved, still in-progress task.
    r.approve();
    const stale = team.createDecision(env.s, r.project, { kind: live.kind, title: live.title, question: live.question, ref_type: "task", ref_id: r.id }, { actor: "system", sessionId: null });
    const active = team.createDecision(env.s, r.project, { kind: live.kind, title: live.title, question: live.question, ref_type: "task", ref_id: other.id }, { actor: "system", sessionId: null });
    new Studio(env.s.db, env.dir);
    expect(team.getDecision(env.s, r.project, stale.id).status).toBe("cancelled");
    expect(r.open().map(d => d.id)).toEqual([active.id]);
    expect(r.alerts()).toHaveLength(1);
    team.answerDecision(env.s, r.project, active.id, { answer: "Accept it as it is" });
    expect(r.alerts()).toHaveLength(0);
  });

  it("an approval goes stale when the reviewed files change; a fresh review fixes it", () => {
    const seed = seedTwoProjects(env.s);
    const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
    updateProject(env.s, seed.A.id, { root_path: folder });
    fs.writeFileSync(path.join(folder, "parser.py"), "v1");
    const t = taskUnderReview(seed, ["parser.py"]);
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "v1 is good" });
    expect(getTask(env.s, seed.A.id, t.id).status).toBe("in_progress");
    fs.writeFileSync(path.join(folder, "parser.py"), "v2 sneaked in");
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    const e = expectCode(() => call(env.s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: t.id, summary: "done", criteria_done: [0] }), "forbidden");
    expect(e.message).toMatch(/parser\.py/);
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "changed after approval", files: ["parser.py"], criteria_open: [0] });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "v2 ok" });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    expect(call(env.s, seed.aCodex, "task_complete", { what_worked: "the plan", what_didnt: "nothing", task_id: t.id, summary: "done", criteria_done: [0] }).status).toBe("completed");
  });
});

describe("decisions for the user", () => {
  it("an agent asks; the user answers; both agents are told", () => {
    const seed = seedTwoProjects(env.s);
    const d = call(env.s, seed.aCodex, "agent_request_decision", {
      kind: "disagreement",
      title: "SQLite or JSON?",
      question: "Which storage should we use?",
      options: [{ label: "SQLite", by: "codex" }, { label: "JSON files", by: "claude" }],
    });
    expect(env.s.db.get<any>("SELECT title FROM notifications ORDER BY created_at DESC LIMIT 1").title).toBe("Decision needed: SQLite or JSON?");
    expectCode(() => team.answerDecision(env.s, seed.A.id, d.id, { answer: "x" }, { actor: "codex", sessionId: null }), "forbidden");
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "SQLite", notes: "we need queries" });
    expect(lastMsg().body).toMatch(/The user decided "SQLite or JSON\?": SQLite\. Notes: we need queries/);
    expectCode(() => team.answerDecision(env.s, seed.A.id, d.id, { answer: "again" }), "conflict");
  });
});

describe("scorecards: from evidence, not opinion", () => {
  it("scores a finished task, compares it with the agent's own rating, and needs 3 tasks before averaging", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Feature", assigned_agent: "codex", acceptance_criteria: ["works"], skill_area: "backend" });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "task_self_assess", { task_id: t.id, rating: 9, notes: "solid" });
    expectCode(() => call(env.s, seed.aClaude, "task_self_assess", { task_id: t.id, rating: 3 }), "forbidden");
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "review please" });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "one issue", findings: [{ severity: "major", title: "Wrong rounding" }] });
    const f = team.listFindings(env.s, seed.A.id, t.id)[0];
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "review_respond", { task_id: t.id, responses: [{ finding_id: f.id, status: "fixed", response: "fixed" }] });
    call(env.s, seed.aCodex, "task_update", { task_id: t.id, acceptance_criteria: [{ text: "works", done: true }] });
    call(env.s, seed.aCodex, "agent_request_review", { task_id: t.id, summary: "fixed" });
    call(env.s, seed.aClaude, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "good" }); // auto-completes
    const card = team.scoreTask(env.s, getTask(env.s, seed.A.id, t.id))!;
    expect(card).toMatchObject({ agent_id: "codex", skill_area: "backend", score: 84, review_rounds: 1, self_rating: 9, calibration: 6 });
    expect(card.breakdown.map((b) => b.points)).toEqual([-8, -8]);
    const overall = team.trackRecords(env.s).find((r) => r.agent_id === "codex" && r.skill_area === "all")!;
    expect([overall.tasks, overall.enough_data, overall.avg_score]).toEqual([1, false, null]);
  });
});

describe("rules file", () => {
  it("adds a marked block to CLAUDE.md and AGENTS.md, keeps the user's own text, and removes cleanly", () => {
    const seed = seedTwoProjects(env.s);
    const folder = fs.mkdtempSync(path.join(env.dir, "rules-"));
    updateProject(env.s, seed.A.id, { root_path: folder });
    fs.writeFileSync(path.join(folder, "CLAUDE.md"), "# My own notes\nKeep this.");
    writeRulesFiles(env.s, seed.A.id);
    writeRulesFiles(env.s, seed.A.id); // refreshing doesn't duplicate it
    const claude = fs.readFileSync(path.join(folder, "CLAUDE.md"), "utf8");
    expect(claude.startsWith("# My own notes\nKeep this.")).toBe(true);
    expect(claude.split(RULES_BEGIN)).toHaveLength(2);
    expect(claude).toMatch(/session_start/);
    expect(fs.readFileSync(path.join(folder, "AGENTS.md"), "utf8")).toMatch(/plan_propose/);
    removeRulesFiles(env.s, seed.A.id);
    expect(fs.readFileSync(path.join(folder, "CLAUDE.md"), "utf8").trim()).toBe("# My own notes\nKeep this.");
    expect(fs.existsSync(path.join(folder, "AGENTS.md"))).toBe(false);
    expect(getProject(env.s, seed.A.id).root_path).toBe(folder);
  });
});

describe("managed instructions", () => {
  it("include the teamwork protocol and the approval policy", () => {
    const p = buildPrompt("P", "claude", "x", "unknown", team.collaborationProtocol({ ...team.DEFAULT_COLLAB, approval_policy: "approve_plans" }));
    expect(p).toMatch(/agent_share_capabilities/);
    expect(p).toMatch(/plan_propose/);
    expect(p).toMatch(/task_self_assess/);
    expect(p).toMatch(/approves every plan/);
  });
});

describe("one plan at a time, skill cards and chat notices", () => {
  it("only one plan at a time; agreeing closes any other open plan", () => {
    const seed = seedWithCards();
    const first = call(env.s, seed.aCodex, "plan_propose", { title: "Codex plan", tasks: planTasks });
    expectCode(() => call(env.s, seed.aClaude, "plan_propose", { title: "Claude plan", tasks: planTasks }), "conflict");
    expectCode(() => call(env.s, seed.aCodex, "plan_propose", { title: "Second", tasks: planTasks }), "conflict");
    // An old stuck plan (left over from before this rule) is closed once another is agreed.
    env.s.db.run("INSERT INTO plans (id, project_id, title, tasks, status, proposed_by, created_at, updated_at) VALUES ('pln_old', ?, 'Old', '[]', 'changes_requested', 'claude', ?, ?)", seed.A.id, "2026-01-01", "2026-01-01");
    call(env.s, seed.aClaude, "plan_respond", { plan_id: first.id, verdict: "agree", notes: "ok" });
    expect(env.s.db.get<any>("SELECT status FROM plans WHERE id = 'pln_old'").status).toBe("superseded");
  });

  it("an agent must share its skill card before planning (when the check-in is on)", () => {
    const seed = seedTwoProjects(env.s);
    expectCode(() => call(env.s, seed.aClaude, "plan_propose", { title: "P", tasks: planTasks }), "conflict");
    team.updateCollabSettings(env.s, seed.A.id, { capability_checkin: false });
    expect(call(env.s, seed.aClaude, "plan_propose", { title: "P", tasks: planTasks }).status).toBe("proposed");
  });

  it("Brimtail notices land in the conversation the agents are working in, not General", async () => {
    const seed = seedWithCards();
    const { createConversation, sendMessage } = await import("../src/domains/messages.js");
    const conv = createConversation(env.s, seed.A.id, { title: "Test 2" });
    sendMessage(env.s, seed.A.id, { conversation_id: conv.id, recipient: null, body: "Build two tools" });
    const p = call(env.s, seed.aCodex, "plan_propose", { title: "Tools", tasks: planTasks });
    call(env.s, seed.aClaude, "plan_respond", { plan_id: p.id, verdict: "agree", notes: "ok" });
    const agreed = env.s.db.get<any>("SELECT conversation_id FROM messages WHERE kind = 'task_assignment' ORDER BY rowid DESC LIMIT 1");
    expect(agreed.conversation_id).toBe(conv.id);
  });

  it("what agents do shows up in chat for the user, never wakes an agent, and follows the setting", () => {
    const seed = seedWithCards();
    const notices = () => env.s.db.all<any>("SELECT * FROM messages WHERE sender = 'system' AND json_extract(metadata, '$.activity') IS NOT NULL ORDER BY rowid");
    const shared = notices();
    expect(shared.map((m) => m.body)).toEqual([expect.stringMatching(/^Claude shared its skill card/), expect.stringMatching(/^Codex shared its skill card/)]);
    expect(shared.every((m) => m.recipient === "user")).toBe(true); // addressed to the user, so no agent wakes
    const t = call(env.s, seed.aCodex, "task_create", { title: "Parser", assigned_agent: "codex", acceptance_criteria: ["parses"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "src/parser.ts" });
    expect(notices().slice(2).map((m) => m.body)).toEqual([
      'Codex created a task: "Parser" for Codex.',
      'Codex started working on "Parser".',
      "Codex locked src/parser.ts.",
    ]);
    team.updateCollabSettings(env.s, seed.A.id, { chat_activity: "key" });
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "src/other.ts" }); // an "everything" event: hidden now
    call(env.s, seed.aCodex, "task_self_assess", { task_id: t.id, rating: 7 }); // a key event: still shown
    expect(notices().at(-1).body).toBe('Codex rated its own work on "Parser" 7/10.');
    expect(notices()).toHaveLength(6);
    team.updateCollabSettings(env.s, seed.A.id, { chat_activity: "off" });
    call(env.s, seed.aCodex, "task_self_assess", { task_id: t.id, rating: 8 });
    expect(notices()).toHaveLength(6);
  });
});
