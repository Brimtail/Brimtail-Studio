// The rules are enforced by what's really there. The first test plays a two-agent job
// in which both take shortcuts, and checks each thing that must not slip through: no board, wrong reviewer, wasted runs, a late fresh start, no README, unrated lessons.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analytics } from "../src/domains/analytics.js";
import { createProject } from "../src/domains/projects.js";
import { sendMessage } from "../src/domains/messages.js";
import { strikeSummary } from "../src/domains/ruleCheck.js";
import { createSnapshot, listSnapshots } from "../src/domains/snapshots.js";
import { getTask } from "../src/domains/tasks.js";
import { guardSettings } from "../src/folderGuard.js";
import { ManagedCoordinator, updateManagedSettings, type Runner, type RunSpec } from "../src/managed.js";
import { call, callRaw, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let coord: ManagedCoordinator | null = null;
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  coord?.dispose();
  coord = null;
  env.cleanup();
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

interface Run { agent: string; spec: RunSpec; do: (tool: string, args?: unknown) => any; end: () => Promise<void> }

function studio() {
  const folder = fs.mkdtempSync(path.join(env.dir, "quiz-"));
  const p = createProject(env.s, { name: "Quiz", root_path: folder });
  updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: true } });
  const waiting: Run[] = [];
  let n = 0;
  const runner: Runner = (spec) =>
    new Promise((resolve) => {
      const token = fs.readFileSync(spec.tokenFile, "utf8");
      waiting.push({
        agent: spec.agent,
        spec,
        do: (tool, args = {}) => callRaw(env.s, token, tool, args),
        end: async () => {
          resolve({ ok: true, cliSession: spec.cliSession ?? `cli-${++n}`, result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 100, tokensOut: 1, contextTokens: 100 });
          for (let i = 0; i < 100 && coord!.state(p.id).agents[spec.agent].run_id && env.s.db.get("SELECT 1 FROM managed_runs WHERE status = 'running' AND agent = ? AND project_id = ? AND rowid = (SELECT MAX(rowid) FROM managed_runs WHERE agent = ?)", spec.agent, p.id, spec.agent); i++) await tick(5);
        },
      });
    });
  coord = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
  const next = async (agent: string): Promise<Run> => {
    for (let i = 0; i < 150; i++) {
      const at = waiting.findIndex((r) => r.agent === agent);
      if (at >= 0) return waiting.splice(at, 1)[0];
      await tick();
    }
    throw new Error(`${agent} was never started`);
  };
  const quiet = async (agent: string) => {
    await tick(120);
    expect(waiting.filter((r) => r.agent === agent)).toHaveLength(0);
  };
  return { p, folder, next, quiet, write: (f: string, body = "x") => (fs.mkdirSync(path.dirname(path.join(folder, f)), { recursive: true }), fs.writeFileSync(path.join(folder, f), body)) };
}
const strikesOf = (pid: string, agent: string) => strikeSummary(env.s, pid).find((x) => x.agent === agent)!;

describe("the quiz job, replayed", () => {
  it("nothing that slipped through last time slips through now", async () => {
    const { p, folder, next, quiet, write } = studio();
    sendMessage(env.s, p.id, { recipient: null, body: "Build a little recipe site as a team" });
    const x1 = await next("codex");
    const c1 = await next("claude");
    c1.do("session_start");
    x1.do("session_start");
    c1.do("agent_share_capabilities", { strengths: ["frontend"] });
    x1.do("agent_share_capabilities", { strengths: ["frontend"] });
    const plan = c1.do("plan_propose", {
      title: "Little recipe site",
      tasks: [
        { title: "Recipe pages and search", assigned_agent: "claude", acceptance_criteria: ["playable"], skill_area: "frontend" },
        { title: "High scores module and styling", assigned_agent: "codex", acceptance_criteria: ["saved", "tested in a browser"], skill_area: "frontend", depends_on: [0] },
        { title: "Review Claude's quiz flow", assigned_agent: "codex", acceptance_criteria: ["agreed"], depends_on: [0], reviews: 0 },
        { title: "Review Codex's high scores", assigned_agent: "claude", acceptance_criteria: ["agreed"], depends_on: [1], reviews: 1 },
      ],
    });
    await c1.end();
    const agreed = x1.do("plan_respond", { plan_id: plan.id, verdict: "agree", notes: "fits" });
    const [flow, scores, , scoresReview] = agreed.created_task_ids as string[];
    x1.do("agent_report_activity", { status: "idle" });
    await x1.end();
    await quiet("codex"); // nothing of Codex's is ready: no run just to say "waiting on Claude"

    // Claude skips the board, and says "working" to get past the check.
    const c2 = await next("claude");
    c2.do("session_start");
    c2.do("task_claim", { task_id: flow });
    c2.do("file_lock_acquire", { path: "index.html" });
    write("index.html");
    // The real guard of this run, with the lock it really took.
    const [, node, script, conf] = /^"(.+?)" "(.+?)" "(.+?)"$/.exec(JSON.parse(fs.readFileSync(c2.spec.guardSettings!, "utf8")).hooks.PreToolUse[0].hooks[0].command)!;
    const edit = (f: string) => spawnSync(node, [script, conf], { input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: path.join(folder, f) }, cwd: folder }), encoding: "utf8" }).status;
    expect([edit("index.html"), edit("test-flow.js")]).toEqual([0, 2]);
    c2.do("file_lock_acquire", { path: "Test-Flow.js" });
    expect(edit("test-flow.js")).toBe(0);
    c2.do("task_self_assess", { task_id: flow, rating: 8 });
    // Completing it without the plan's review is refused.
    expect(expectCode(() => c2.do("task_complete", { task_id: flow, summary: "done", criteria_done: [0], what_worked: "x", what_didnt: "y" }), "conflict").message).toMatch(/agent_request_review/);
    c2.do("agent_request_review", { task_id: flow, summary: "flow done", what_worked: "small node check", what_didnt: "nothing" });
    c2.do("agent_report_activity", { status: "working", activity: "waiting for Codex" });
    await c2.end();
    expect(env.s.db.get<any>("SELECT summary FROM checkpoints WHERE project_id = ? ORDER BY rowid DESC LIMIT 1", p.id)?.summary).toMatch(/Claude finished a run/);
    expect(strikesOf(p.id, "claude")).toMatchObject({ count: 1, recent: [{ rule: "plan_board" }] });
    const c3 = await next("claude"); // sent straight back for it
    expect(c3.do("agent_read_inbox", { unread_only: true }).messages.map((m: any) => m.body).join()).toMatch(/Make the Canvas board/);
    c3.do("canvas_create", { title: "Little recipe site", cards: [{ kind: "note", text: "Quiz flow" }] });
    c3.do("lesson_record", { title: "Make the board before the first task", text: "Brimtail asks for it" });
    c3.do("agent_report_activity", { status: "idle" });
    await c3.end();

    // Codex approves: the task and its review complete, and nobody is woken just to press "complete".
    const x2 = await next("codex");
    x2.do("session_start", { continuing: true });
    x2.do("agent_submit_review", { task_id: flow, verdict: "approved", notes: "plays well" });
    expect(getTask(env.s, p.id, flow)).toMatchObject({ status: "completed", assigned_agent: "claude" });
    await quiet("claude");
    const old = x2.spec.cliSession;
    await x2.end();

    // Its next task starts in a fresh conversation, although only a review ended before it.
    const x3 = await next("codex");
    expect(old).toBeTruthy();
    expect(x3.spec.cliSession).toBeNull();
    x3.do("session_start");
    const claimed = x3.do("task_claim", { task_id: scores });
    const lessons = [...claimed.lessons.checklist, ...claimed.lessons.examples].map((l: any) => ({ lesson_id: l.id, helped: true }));
    expect(lessons.length).toBeGreaterThan(0);
    x3.do("file_lock_acquire", { path: "scores.js" });
    expect(expectCode(() => x3.do("file_lock_acquire", { path: ".quiz-profile" }), "conflict").message).toMatch(/\.brimtail-temp\/\.quiz-profile/);
    write("scores.js");
    write("extra.js"); // not locked
    write(".brimtail-temp/.quiz-profile/Local State");
    // Codex can't open a browser: only that check moves, not its task.
    const help = { task_id: scores, tried: "Edge and Chrome fail with a GPU error", problem: "Can you verify index.html in a real browser?" };
    for (const l of lessons) x3.do("lesson_feedback", { task_id: scores, lesson_id: l.lesson_id, useful: true });
    // In the real job Codex passed its task on without ever rating it.
    expect(expectCode(() => x3.do("task_ask_for_help", help), "conflict").message).toMatch(/task_self_assess/);
    x3.do("task_self_assess", { task_id: scores, rating: 7 });
    expect(x3.do("task_ask_for_help", help)).toMatchObject({ review_by: "claude" });
    expect(getTask(env.s, p.id, scores)).toMatchObject({ assigned_agent: "codex", status: "under_review" });
    expect(getTask(env.s, p.id, scoresReview).assigned_agent).toBe("claude");
    x3.do("lesson_record", { title: "Headless Edge fails in the Codex sandbox", text: "GPU error" });
    await x3.end();
    expect(strikesOf(p.id, "codex").recent[0]).toMatchObject({ rule: "lock_first", detail: expect.stringMatching(/: extra\.js\./) });

    // Claude checks it while reviewing. That was the last task: the wrap-up list follows by itself.
    const c4 = await next("claude");
    write("screenshots/desktop.png");
    c4.do("session_start");
    c4.do("agent_submit_review", { task_id: scores, verdict: "approved", notes: "Headless Edge works with --disable-gpu: 22 of 22 checks pass." });
    expect(getTask(env.s, p.id, scores)).toMatchObject({ status: "completed", assigned_agent: "codex" });
    const titles = env.s.db.all<any>("SELECT title FROM memories WHERE project_id = ? AND category = 'lesson'", p.id).map((m) => m.title).join("\n");
    expect(titles).toMatch(/Solved: Headless Edge works with --disable-gpu/);
    expect(titles).not.toMatch(/Can you verify/); // the question isn't a lesson
    await c4.end();

    const c5 = await next("claude");
    c5.do("session_start");
    const e = expectCode(() => c5.do("agent_send_message", { recipient: "user", kind: "completion", body: "All done" }), "conflict");
    expect(e.message).toMatch(/README\.md[\s\S]*screenshots\/desktop\.png[\s\S]*playbook[\s\S]*progress/);
    expect(e.message).not.toMatch(/Canvas/); // the board is there
    c5.do("agent_report_activity", { status: "working", activity: "all done" });
    await c5.end(); // leaves anyway
    const c6 = await next("claude"); // sent back
    if (strikesOf(p.id, "claude").needs_rules) {
      c6.do("checkpoint_save", { summary: "wrapping up" });
      c6.do("rules_reread");
    }
    write("README.md", "# Quiz\n" + "Open index.html in a browser. Run node test-flow.js to test it. ".repeat(4));
    c6.do("artifact_share", { path: "screenshots/desktop.png", kind: "screenshot", title: "Desktop" });
    c6.do("playbook_save", { title: "Small website" });
    c6.do("project_update_progress", { progress: "Quiz complete." });
    c6.do("agent_send_message", { recipient: "user", kind: "completion", body: "The quiz is finished. Not checked: a real phone." });
    c6.do("lesson_record", { title: "Write the README before the summary", text: "Brimtail checks it" });
    expect(c6.do("agent_report_activity", { status: "idle" })).toMatchObject({ ok: true });
    await c6.end();
    await quiet("claude");
    await quiet("codex");

    expect(env.s.db.get<any>("SELECT wrap_up FROM plans WHERE id = ?", plan.id).wrap_up).toBe("done");
    expect(fs.existsSync(path.join(folder, ".brimtail-temp"))).toBe(false); // emptied by Brimtail
    expect(env.s.db.get<any>("SELECT COUNT(*) n FROM lesson_serves WHERE useful IS NULL").n).toBe(0);
    const a = analytics(env.s, p.id).agents;
    expect(a.map((x) => [x.agent, x.tasks_completed]).sort()).toEqual([["claude", 1], ["codex", 1]]);
    // Codex shows up in every number that applies to it.
    const cx = a.find((x) => x.agent === "codex")!;
    expect(cx).toMatchObject({ avg_score: { value: 100, n: 1 }, self_rating: { value: 7, n: 1 }, first_pass_review: { value: 100, n: 1 }, avg_task_minutes: { n: 1 }, reviews_done: 1 });
    expect(env.s.db.get<any>("SELECT COUNT(*) n FROM managed_runs").n).toBe(9); // it was 14
  }, 30_000);
});

describe("limits of the enforcement", () => {
  it("after two send-backs Brimtail tells you what's missing instead of looping", async () => {
    const { p, next, quiet } = studio();
    sendMessage(env.s, p.id, { recipient: "claude", body: "go" });
    const c1 = await next("claude");
    c1.do("session_start");
    const t = c1.do("task_create", { title: "Research notes", assigned_agent: "claude", acceptance_criteria: ["x"], skill_area: "research" });
    env.s.db.run(
      "INSERT INTO plans (id, project_id, title, status, proposed_by, created_task_ids, wrap_up, created_at, updated_at) VALUES ('pln_x', ?, 'Research', 'agreed', 'claude', ?, 'open', ?, ?)",
      p.id, JSON.stringify([t.id]), new Date().toISOString(), new Date().toISOString(),
    );
    c1.do("task_claim", { task_id: t.id });
    c1.do("task_self_assess", { task_id: t.id, rating: 8 });
    c1.do("task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "reading", what_didnt: "nothing" });
    await c1.end();
    for (let i = 0; i < 2; i++) await (await next("claude")).end();
    await quiet("claude");
    expect(env.s.db.get<any>("SELECT body FROM notifications WHERE title = 'Not finished: Research'")?.body).toMatch(/README/);
  });

  it("a real takeover still changes hands, and both agents get the credit", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Walk cycle", assigned_agent: "codex", acceptance_criteria: ["no sliding"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    expect(call(env.s, seed.aCodex, "task_ask_for_help", { task_id: t.id, tried: "IK", problem: "feet slide" }).handed_to).toBe("claude");
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    call(env.s, seed.aClaude, "task_complete", { task_id: t.id, summary: "ok", criteria_done: [0], what_worked: "Locked the feet with IK targets", what_didnt: "nothing" });
    const both = analytics(env.s, seed.A.id).agents;
    expect(both.map((x) => [x.tasks_completed, x.avg_task_minutes.n, x.self_rating.n])).toEqual([[1, 1, 1], [1, 1, 1]]);
    const l = env.s.db.get<any>("SELECT content FROM memories WHERE title LIKE 'Worked: Locked the feet%'");
    expect(l.content).toMatch(/Problem: feet slide/); // the solution carries the problem it solved
  });
});

describe("files", () => {
  it("Claude can only edit files it has locked", () => {
    const root = fs.mkdtempSync(path.join(env.dir, "guard-"));
    const locks = path.join(env.dir, "locks.json");
    const { settingsFile } = guardSettings(env.dir, "r1", [root], [], locks);
    const [, node, script, conf] = /^"(.+?)" "(.+?)" "(.+?)"$/.exec(JSON.parse(fs.readFileSync(settingsFile, "utf8")).hooks.PreToolUse[0].hooks[0].command)!;
    const edit = (file: string, tool = "Edit") => spawnSync(node, [script, conf], { input: JSON.stringify({ tool_name: tool, tool_input: { file_path: path.join(root, file) }, cwd: root }), encoding: "utf8" });
    const until = new Date(Date.now() + 60_000).toISOString();
    fs.writeFileSync(locks, JSON.stringify([{ path: "src/app.js", until }, { path: "old.js", until: "2020-01-01T00:00:00Z" }]));
    expect(edit("src/App.js").status).toBe(0);
    expect(edit("src/other.js")).toMatchObject({ status: 2, stderr: expect.stringMatching(/lock src\/other\.js first/) });
    expect(edit("old.js").status).toBe(2); // that lock ran out
    expect(edit("src/other.js", "Read").status).toBe(0);
    expect(edit(".brimtail-temp/try.js", "Write").status).toBe(0);
  });

  it("Time Machine leaves out browser profiles and the temp folder", () => {
    const root = fs.mkdtempSync(path.join(env.dir, "tm-"));
    const p = createProject(env.s, { name: "TM", root_path: root });
    for (const f of ["index.html", ".quiz-profile/Local State", ".quiz-profile/Default/Preferences", ".quiz-profile/Crashpad/x", ".brimtail-temp/junk.js"]) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), "x");
    }
    createSnapshot(env.s, p.id, { label: "a" });
    expect(listSnapshots(env.s, p.id)[0].file_count).toBe(1);
  });
});
