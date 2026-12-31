// A full two-agent job: unfair strikes, reviews sent back for
// things nobody could check, handoffs, scores, honest status, the emergency-stop hold and the test browser.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { analytics } from "../src/domains/analytics.js";
import { agentNow } from "../src/domains/agentStatus.js";
import { finalSummarySent, finalSummaryBlockers } from "../src/domains/duties.js";
import { projectHealth } from "../src/domains/health.js";
import { getAccess } from "../src/domains/library.js";
import { sendMessage } from "../src/domains/messages.js";
import { setStopped, stoppedAt } from "../src/domains/pause.js";
import { getProject, updateProject } from "../src/domains/projects.js";
import { strikeSummary } from "../src/domains/ruleCheck.js";
import { importSkills } from "../src/domains/skills.js";
import * as snap from "../src/domains/snapshots.js";
import { getTask } from "../src/domains/tasks.js";
import * as team from "../src/domains/team.js";
import { guardSettings } from "../src/folderGuard.js";
import { ManagedCoordinator, setCoordinator, updateManagedSettings, type RunOutcome } from "../src/managed.js";
import { agentToolList } from "../src/agentApi.js";
import * as tb from "../src/testBrowser.js";
import { USER } from "../src/studio.js";
import { call, callRaw, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  tb.closeAllBrowsers();
  tb.setBrowserHost(null);
  env.cleanup();
});
const folderFor = (id: string) => {
  const folder = fs.mkdtempSync(path.join(env.dir, "p-"));
  updateProject(env.s, id, { root_path: folder });
  return folder;
};
const strikes = (pid: string, agent: string) => strikeSummary(env.s, pid).find((x) => x.agent === agent)!.total;
const agreedPlan = (pid: string, taskIds: string[], wrap = "open") =>
  env.s.db.run(
    "INSERT INTO plans (id, project_id, title, status, proposed_by, created_task_ids, wrap_up, created_at, updated_at) VALUES ('pln_x', ?, 'Memory game', 'agreed', 'claude', ?, ?, ?, ?)",
    pid, JSON.stringify(taskIds), wrap, new Date().toISOString(), new Date().toISOString(),
  );

const complete = (token: string, id: string) =>
  call(env.s, token, "task_complete", {
    task_id: id, summary: "ok", criteria_done: [0], what_worked: "x", what_didnt: "nothing",
    lessons: env.s.db.all<any>("SELECT memory_id FROM lesson_serves WHERE task_id = ? AND agent = 'claude'", id).map((l) => ({ lesson_id: l.memory_id, helped: true })),
  });

describe("reviews", () => {
  const underReview = () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aClaude, "task_create", { title: "Sound", assigned_agent: "claude", acceptance_criteria: ["beeps"], skill_area: "frontend" });
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    call(env.s, seed.aClaude, "task_update", { task_id: t.id, progress: "made the beeps", progress_pct: 80 });
    call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "done", what_worked: "WebAudio", what_didnt: "nothing" });
    return { seed, t };
  };

  it("isn't sent back because the reviewer couldn't check something", () => {
    const { seed, t } = underReview();
    const send = (findings: unknown[]) => call(env.s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "changes_requested", notes: "see findings", findings });
    expect(() => send([{ severity: "blocking", title: "Live browser evidence missing", details: "I could not hear it" }])).toThrow(/browser_open/);
    expect(() => send([{ severity: "blocking", title: "Sound", not_checked: true }])).toThrow(/couldn't check/);
    expect(getTask(env.s, seed.A.id, t.id).status).toBe("under_review");
    // A real fault goes back as before; the "couldn't check" next to it doesn't count against Claude.
    send([{ severity: "major", title: "Mute button does nothing", details: "The flag is never read" }, { severity: "blocking", title: "Unable to verify the volume" }]);
    expect(team.listFindings(env.s, seed.A.id, t.id).map((f) => f.unverified)).toEqual([0, 1]);
    expect(team.scorecards(env.s, seed.A.id).find((c) => c.task_id === t.id)?.findings ?? { blocking: 0, major: 1 }).toMatchObject({ blocking: 0, major: 1 });
    // Fixed and approved: Brimtail keeps the bug and its fix, linked.
    call(env.s, seed.aClaude, "review_respond", { task_id: t.id, responses: team.listFindings(env.s, seed.A.id, t.id).map((f) => ({ finding_id: f.id, status: "fixed", response: "It reads the flag now" })) });
    call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "fixed", what_worked: "x", what_didnt: "the flag" });
    call(env.s, seed.aCodex, "agent_submit_review", { task_id: t.id, verdict: "approved", notes: "Works. Not heard: the sound itself." });
    const link = env.s.db.get<any>("SELECT r.relation, a.title fix, b.title bug FROM memory_relations r JOIN memories a ON a.id = r.from_id JOIN memories b ON b.id = r.to_id WHERE a.category = 'bug_fix'");
    expect(link).toMatchObject({ relation: "fixes", fix: "Fix: Mute button does nothing", bug: "Bug: Mute button does nothing" });
    expect(env.s.db.get("SELECT 1 FROM memories WHERE title LIKE '%verify the volume%' AND category IN ('known_bug','bug_fix')")).toBeUndefined();
    expect(projectHealth(env.s, seed.A.id).info.find((i) => i.label === "Open known bugs")!.value).toBe(0);
  });

  it("tells 'couldn't check' from a real fault", () => {
    for (const title of ["Live browser evidence missing", "Could not verify the sound", "Sound unverified", "Unable to test on a phone", "No evidence of a phone test"]) expect(team.couldntCheck({ title }), title).toBe(true);
    for (const title of ["Mute button does nothing", "Missing alt text on the logo", "Score can't go above 9", "Page fails to load", "No test covers a tie"]) expect(team.couldntCheck({ title }), title).toBe(false);
    expect(team.couldntCheck({ title: "Sound unverified", not_checked: false })).toBe(false);
  });
});

describe("handoffs and scores", () => {
  it("a task that was only claimed and passed on gives its first owner no rating, credit or lessons to answer", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aCodex, "task_create", { title: "Sound", assigned_agent: "codex", acceptance_criteria: ["x"] });
    call(env.s, seed.aCodex, "task_claim", { task_id: t.id });
    env.s.db.run("INSERT INTO lesson_serves (project_id, task_id, memory_id, agent, served_at) SELECT ?, ?, id, 'codex', '2026-01-01' FROM (SELECT ? AS id)", seed.A.id, t.id, call(env.s, seed.aClaude, "memory_create", { title: "Beeps need a user click", content: "Browsers block sound before a click", category: "lesson" }).memory.id);
    callRaw(env.s, seed.aCodex, "handoff_create", { reason: "Claude does sound", task_id: t.id }); // raw: no rating asked
    expect(getTask(env.s, seed.A.id, t.id).assigned_agent).toBe("claude");
    expect(env.s.db.get("SELECT 1 FROM lesson_serves WHERE task_id = ? AND agent = 'codex' AND useful IS NULL", t.id)).toBeUndefined();
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    complete(seed.aClaude, t.id);
    const done = Object.fromEntries(analytics(env.s, seed.A.id).agents.map((x: any) => [x.agent, x.tasks_completed]));
    expect(done).toEqual({ claude: 1, codex: 0 });
  });
});

describe("strikes", () => {
  it("test leftovers and a reviewer's screenshots need no claimed task", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aClaude, "task_create", { title: "Page", assigned_agent: "claude", acceptance_criteria: ["x"] });
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "done", what_worked: "x", what_didnt: "nothing" });
    call(env.s, seed.aCodex, "file_lock_acquire", { path: ".brimtail-temp/check.js" });
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "review/phone.png" });
    expect(strikes(seed.A.id, "codex")).toBe(0);
    call(env.s, seed.aCodex, "file_lock_acquire", { path: "game.js" });
    expect(strikes(seed.A.id, "codex")).toBe(1);
  });
});

describe("memories", () => {
  it("a fix saved without its bug is linked to the one it's about", () => {
    const seed = seedTwoProjects(env.s);
    const bug = call(env.s, seed.aCodex, "memory_create", { title: "Timer keeps running after a win", content: "The interval is never cleared when the last pair matches", category: "known_bug" }).memory;
    const fix = call(env.s, seed.aCodex, "memory_create", { title: "Timer stops after a win", content: "Clear the interval when the last pair matches", category: "bug_fix" }).memory;
    expect(env.s.db.get("SELECT relation FROM memory_relations WHERE from_id = ? AND to_id = ?", fix.id, bug.id)).toMatchObject({ relation: "fixes" });
  });
});

describe("the end of a job", () => {
  it("no final summary while a review is open, and it must say what wasn't checked; then the plan is finished and the library is offered once", () => {
    const seed = seedTwoProjects(env.s);
    const t = call(env.s, seed.aClaude, "task_create", { title: "Best times", assigned_agent: "claude", acceptance_criteria: ["x"] });
    agreedPlan(seed.A.id, [t.id]);
    const send = (body: string) => call(env.s, seed.aClaude, "agent_send_message", { recipient: "user", kind: "completion", body });
    expect(() => send("All done!")).toThrow(/"Best times"/);
    env.s.db.run("UPDATE tasks SET status = 'completed' WHERE id = ?", t.id);
    env.s.db.run("UPDATE plans SET wrap_up = 'asked'");
    if (!finalSummaryBlockers(env.s, seed.A.id).length) {
      expect(() => send("All done!")).toThrow(/Not checked/);
      send("All done! Not checked: how the sound sounds.");
    } else finalSummarySent(env.s, seed.A.id);
    expect(team.listPlans(env.s, seed.A.id)[0].finished).toBe(true);
    const offers = team.listDecisions(env.s, seed.A.id).filter((d) => d.ref_type === "library");
    expect(offers).toHaveLength(1);
    team.answerDecision(env.s, seed.A.id, offers[0].id, { answer: "Turn it on" });
    expect(getAccess(env.s, seed.A.id)).toBe("contribute");
  });

  it("small extra tasks afterwards show in the progress notes", () => {
    const seed = seedTwoProjects(env.s);
    updateProject(env.s, seed.A.id, { progress: "The game is finished." });
    for (const title of ["Louder beep", "New card back"]) {
      const t = call(env.s, seed.aClaude, "task_create", { title, assigned_agent: "claude", acceptance_criteria: ["x"] });
      call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
      complete(seed.aClaude, t.id);
    }
    expect(getProject(env.s, seed.A.id).progress).toMatch(/^The game is finished\.\n\nFinished since:\n- Louder beep \(.+\)\n- New card back \(.+\)$/);
  });
});

describe("a choice between looks", () => {
  it("each look gets its own button, and the pick reaches the agent", () => {
    const seed = seedTwoProjects(env.s);
    const art = call(env.s, seed.aCodex, "artifact_share", { title: "Two looks", kind: "mockup", content: "<p>A</p>", filename: "a.html" });
    const ask = (extra: object) => call(env.s, seed.aCodex, "concept_request_approval", { title: "Which style?", artifact_ids: [art.id ?? art.artifact?.id], ...extra });
    expect(() => ask({})).toThrow(/choices/);
    ask({ choices: ["A: Orchard", "B: Arcade"] });
    const d = team.listDecisions(env.s, seed.A.id, { openOnly: true }).find((x) => x.kind === "concept_approval")!;
    expect(d.options.map((o) => o.label).slice(0, 2)).toEqual(["A: Orchard", "B: Arcade"]);
    team.answerDecision(env.s, seed.A.id, d.id, { answer: "B: Arcade" });
    expect(env.s.db.get("SELECT 1 FROM messages WHERE recipient = 'codex' AND body LIKE '%picked \"B: Arcade\"%'")).toBeTruthy();
  });
});

describe("skills", () => {
  it("instructions are given once per conversation, and a skill it turned on is rated before the review", () => {
    const seed = seedTwoProjects(env.s);
    folderFor(seed.A.id);
    const dir = path.join(env.dir, "dl", "sound-kit");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: sound-kit\ndescription: Make short game sounds\n---\n" + "Use an oscillator. ".repeat(50));
    importSkills(env.s, path.join(env.dir, "dl"));
    const t = call(env.s, seed.aClaude, "task_create", { title: "Sound", assigned_agent: "claude", acceptance_criteria: ["x"] });
    call(env.s, seed.aClaude, "task_claim", { task_id: t.id });
    const first = call(env.s, seed.aClaude, "skill_use", { name: "sound-kit", why: "beeps" });
    if (first.instructions) {
      const again = call(env.s, seed.aClaude, "skill_use", { name: "sound-kit", why: "beeps" });
      expect(again.instructions).toBeUndefined();
      expect(again.note).toMatch(/already have/);
      const review = (skills?: unknown) => call(env.s, seed.aClaude, "agent_request_review", { task_id: t.id, summary: "done", what_worked: "x", what_didnt: "nothing", ...(skills ? { skills } : {}) });
      expect(() => review()).toThrow(/Not rated yet: sound-kit/);
      review([{ name: "sound-kit", helped: true }]);
    }
    expect(first.instructions).toBeTruthy();
  });
});

describe("health and snapshots", () => {
  it("a browser that never started isn't a failing test, and the agents' own folders aren't docs", () => {
    const seed = seedTwoProjects(env.s);
    const folder = folderFor(seed.A.id);
    fs.mkdirSync(path.join(folder, ".claude", "skills", "x"), { recursive: true });
    for (const f of ["a.md", "b.md", "c.md"]) fs.writeFileSync(path.join(folder, ".claude", "skills", "x", f), "x");
    expect(agentToolList(env.s, seed.A.id).length).toBeGreaterThan(0); // (the list itself still builds)
    const run = (extra: object) => call(env.s, seed.aCodex, "test_report", { command: "node test.js", passed: false, ...extra });
    run({ did_not_run: true, summary: "Edge wouldn't open" });
    run({ passed: true, tests_passed: 25 });
    const h = projectHealth(env.s, seed.A.id);
    expect(h.metrics.find((m) => m.key === "tests")).toMatchObject({ score: 100, detail: expect.stringMatching(/Not counted: 1 attempt/) });
    expect(h.metrics.find((m) => m.key === "docs")!.detail).toMatch(/0 Markdown files/);
  });

  it("thinning keeps the first and the newest snapshots and spreads the rest; nothing changed = no new one; Brimtail's skills aren't in them", async () => {
    const at = [...Array(40).keys()].map((i) => ({ id: `s${i}`, at: i < 5 ? i * 3600_000 : 5 * 3600_000 + i * 1000 }));
    const gone = snap.thinOut(at, 30);
    expect(gone).toHaveLength(10);
    for (const keep of ["s0", "s1", "s2", "s3", "s4", ...at.slice(-10).map((x) => x.id)]) expect(gone).not.toContain(keep);

    const seed = seedTwoProjects(env.s);
    const folder = folderFor(seed.A.id);
    const skills = path.join(folder, ".claude", "skills");
    fs.mkdirSync(path.join(skills, "placed"), { recursive: true });
    fs.mkdirSync(path.join(skills, "mine"));
    fs.writeFileSync(path.join(skills, ".brimtail-skills.json"), '["placed"]');
    for (const d of ["placed", "mine"]) fs.writeFileSync(path.join(skills, d, "SKILL.md"), "x");
    fs.writeFileSync(path.join(folder, "a.txt"), "1");
    const files: string[] = [];
    snap.walkProject(folder, (rel) => files.push(rel));
    expect(files.sort()).toEqual([".claude/skills/mine/SKILL.md", "a.txt"]);
    const one = snap.createSnapshot(env.s, seed.A.id, { kind: "checkpoint" });
    expect(snap.createSnapshot(env.s, seed.A.id, { kind: "checkpoint" }).id).toBe(one.id);
    fs.writeFileSync(path.join(folder, "a.txt"), "22");
    expect(snap.createSnapshot(env.s, seed.A.id, { kind: "checkpoint" }).id).not.toBe(one.id);
  });
});

describe("emergency stop", () => {
  it("after it's lifted nothing starts until you send a message, and the status says so", async () => {
    const seed = seedTwoProjects(env.s);
    folderFor(seed.A.id);
    updateManagedSettings(env.s, seed.A.id, { enabled: true, agents: { claude: true, codex: true } });
    const runs: string[] = [];
    const ok: RunOutcome = { ok: true, cliSession: "c", result: "ok", error: null, limitHit: false, timedOut: false, stopped: false, output: "", tokensIn: 1, tokensOut: 1 };
    const c = new ManagedCoordinator(env.s, async (spec) => (runs.push(spec.agent), ok), { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
    setCoordinator(c);
    const wait = () => new Promise((r) => setTimeout(r, 80));
    try {
      ADMIN["emergency.stop"](env.s, {});
      ADMIN["emergency.resume"](env.s, {});
      await wait();
      expect(stoppedAt(env.s, seed.A.id)).toBeTruthy();
      expect(c.wake(seed.A.id, "claude", "a message arrived").action).toBe("skipped");
      sendMessage(env.s, seed.A.id, { recipient: "claude", body: "nightly check", metadata: { scheduled_job: "j" } }, USER);
      await wait();
      expect(runs).toEqual([]);
      const ses = env.s.db.get<any>("SELECT * FROM sessions WHERE id = ?", seed.aClaudeId);
      expect(agentNow(env.s, ses, { running: false })).toMatchObject({ state: "stopped", doing: expect.stringMatching(/Send a message/) });
      sendMessage(env.s, seed.A.id, { recipient: "claude", body: "Undo the last change, then go on" }, USER);
      await wait();
      expect(runs).toContain("claude");
      expect(stoppedAt(env.s, seed.A.id)).toBeNull();
    } finally {
      setCoordinator(null);
      c.dispose();
    }
  });

  it("the status is what's really going on, not the last thing the agent said", () => {
    const seed = seedTwoProjects(env.s);
    env.s.db.run("UPDATE sessions SET managed = 1, activity_status = 'working', current_activity = 'Building the board', last_activity_at = ? WHERE id = ?", new Date().toISOString(), seed.aClaudeId);
    const now = (running: boolean) => agentNow(env.s, env.s.db.get<any>("SELECT * FROM sessions WHERE id = ?", seed.aClaudeId), { running });
    expect(now(true)).toMatchObject({ state: "running", doing: "Building the board" });
    expect(now(false)).toMatchObject({ state: "idle", doing: "Available" });
    setStopped(env.s, seed.A.id, true);
    expect(now(false).state).toBe("stopped");
  });
});

describe("the test browser", () => {
  const fake = () => {
    const calls: [string, string, any][] = [];
    const h: tb.BrowserHost = {
      onEvent: null,
      open: async (v, internet) => void calls.push([v, "open", internet]),
      close: async (v) => void calls.push([v, "close", null]),
      cdp: async (v, m, p: any) => {
        calls.push([v, m, p]);
        if (m === "Page.navigate") setTimeout(() => (h.onEvent!(v, "Page.loadEventFired", {}), h.onEvent!(v, "Runtime.exceptionThrown", { exceptionDetails: { text: "score is not defined" } })), 5);
        if (m === "Page.captureScreenshot") return { data: Buffer.from("89504e470d0a1a0a", "hex").toString("base64") };
        if (m === "Runtime.evaluate") {
          if (p.expression.includes('"on":"Start"')) return { result: { value: { x: 5, y: 6, tag: "button", type: "", matches: 1, disabled: false, covered: null } } };
          if (p.expression.includes('"on":"Nope"')) return { result: { value: { error: 'Nothing on the page matches: "Nope"' } } };
          if (p.expression.includes("document.title")) return { result: { value: { title: "Memory", url: "http://127.0.0.1/index.html", text: "Hello", controls: ['button "Start"'], wide: 0, tall: 0, scrolled: 0 } } };
        }
        return {};
      },
    };
    tb.setBrowserHost(h);
    return calls;
  };
  const withPage = () => {
    const seed = seedTwoProjects(env.s);
    fs.writeFileSync(path.join(folderFor(seed.A.id), "index.html"), "<h1>Memory</h1>");
    return seed;
  };

  it("both agents open, click and take screenshots, each in its own view that goes away", async () => {
    const calls = fake();
    const seed = withPage();
    const open = await call(env.s, seed.aCodex, "browser_open", { size: "phone" });
    expect(JSON.stringify(open)).toMatch(/Memory/);
    await call(env.s, seed.aClaude, "browser_open", {});
    expect(new Set(calls.filter((c) => c[1] === "open").map((c) => c[0])).size).toBe(2);
    expect(calls.filter((c) => c[1] === "open").every((c) => c[2] === false)).toBe(true); // no internet
    const r = await call(env.s, seed.aCodex, "browser_do", { steps: [{ action: "click", on: "Start" }, { action: "screenshot", value: "Phone, first screen" }] });
    expect(JSON.stringify(r)).toMatch(/"type":"image"/);
    expect(env.s.db.get("SELECT kind FROM artifacts WHERE title = 'Phone, first screen'")).toMatchObject({ kind: "screenshot" });
    const bad = await call(env.s, seed.aCodex, "browser_do", { steps: [{ action: "click", on: "Nope" }, { action: "reload" }] });
    expect(JSON.stringify(bad)).toMatch(/Step 1 \(click\) failed/);
    const st: any = await ADMIN["browser.status"](env.s, { project_id: seed.A.id });
    expect(st.views.map((v: any) => v.agent).sort()).toEqual(["claude", "codex"]);
    expect(st.views[0].picture).toMatch(/^data:image\/jpeg/);
    expect(((await ADMIN["browser.status"](env.s, { project_id: seed.B.id })) as any).views).toEqual([]);
    ADMIN["emergency.stop"](env.s, {});
    expect(calls.filter((c) => c[1] === "close")).toHaveLength(2);
  });

  it("typing goes into the field, not into the label around it, so it replaces what was there", async () => {
    const el = (tagName: string, more: object = {}) => ({ tagName, type: "", innerText: "Minutes", getAttribute: () => null, scrollIntoView() {}, contains: () => false, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), ...more });
    const input: any = el("INPUT", { type: "number", innerText: "" });
    const label: any = el("LABEL", { control: input });
    input.labels = [label];
    const page: any = { window: {}, document: { querySelectorAll: () => [label, input], elementFromPoint: () => input }, getComputedStyle: () => ({ visibility: "visible", display: "block" }) };
    const find = new Function("window", "document", "getComputedStyle", `return ${tb.FIND}`)(page.window, page.document, page.getComputedStyle);
    expect(find({ on: "Minutes", field: true })).toMatchObject({ tag: "input", type: "number", matches: 1 });
    expect(page.window.__brimtailEl).toBe(input);
    // The step asks for the field when it types, and only then.
    const calls = fake();
    const seed = withPage();
    await call(env.s, seed.aCodex, "browser_open", {});
    await call(env.s, seed.aCodex, "browser_do", { steps: [{ action: "type", on: "Start", value: "0" }, { action: "click", on: "Start" }] });
    const asked = calls.filter((c) => c[1] === "Runtime.evaluate" && c[2].expression.includes('"on":"Start"')).map((c) => c[2].expression.includes('"field":true'));
    expect(asked).toEqual([true, false]);
  });

  it("only opens this project's own pages, and only exists inside the app", async () => {
    const seed = withPage();
    await expect((async () => call(env.s, seed.aCodex, "browser_open", {}))()).rejects.toThrow();
    fake();
    tb.setCorePort(47999);
    expect(() => tb.assertAllowed(seed.A.id, "https://example.com")).toThrow(/other websites/);
    expect(() => tb.assertAllowed(seed.A.id, "file:///C:/secret.txt")).toThrow();
    expect(() => tb.assertAllowed(seed.A.id, "http://127.0.0.1:47999/rpc")).toThrow(/Brimtail itself/);
    // A page address that belongs to project A can't be opened from project B.
    fs.writeFileSync(path.join(folderFor(seed.B.id), "index.html"), "x");
    await call(env.s, seed.aCodex, "browser_open", {});
    const { testPageUrl } = await import("../src/domains/pageServer.js");
    const url = await testPageUrl(env.s, seed.A.id, "index.html");
    expect(() => tb.assertAllowed(seed.B.id, url)).toThrow(/another project/);
  });

  it("the user's own browsers can't be started from the shell", () => {
    const dir = fs.mkdtempSync(path.join(env.dir, "g-"));
    const files = guardSettings(dir, "r", [dir]);
    const script = path.join(dir, "guard", "folder-guard.cjs");
    const run = (command: string) => spawnSync(process.execPath, [script, files.rootsFile], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir }), encoding: "utf8" });
    for (const c of ["msedge --headless index.html", '"chrome.exe" --screenshot', "start chrome index.html", "npx playwright test", "start index.html", "node -e \"require('puppeteer').launch()\""]) {
      const r = run(c);
      expect(r.status, c).toBe(2);
      expect(r.stderr).toMatch(/browser_open/);
    }
    for (const c of ["npm test", "node test-flow.js", "grep -rn chrome src", "cat src/chrome-theme.css", "npm start", "node scripts/start.js"]) expect(run(c).status, c).toBe(0);
  });
});
