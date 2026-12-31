// Project Health (L3): a score out of 100 for the software being built, from a transparent formula.
// Every metric is measured from real data (test runs, dependency audits, tasks, reviews, files).
// A metric with no data is "unknown": it is left out of the total, never guessed, and the page
// says how much of the total weight is actually known.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HealthConfig, HealthMetric, HealthRun, ProjectHealth } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid } from "../errors.js";
import { killPids } from "../procs.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject, updateProject } from "./projects.js";
import { walkProject } from "./snapshots.js";

export const DEFAULT_HEALTH: HealthConfig = { test_command: "" };

export function getHealthConfig(s: Studio, projectId: string): HealthConfig {
  return { ...DEFAULT_HEALTH, ...((getProject(s, projectId).settings as any)?.health ?? {}) };
}

/** Only the user sets the test command: it runs as them, in the project folder. */
export function updateHealthConfig(s: Studio, projectId: string, patch: Partial<HealthConfig>, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can set the test command");
  const p = getProject(s, projectId);
  const next = { ...getHealthConfig(s, projectId), ...patch };
  next.test_command = String(next.test_command ?? "").trim().slice(0, 500);
  updateProject(s, projectId, { settings: { ...p.settings, health: next } }, a);
  s.emit({ topic: "health", project_id: projectId });
  return next;
}

export type Runner = (command: string, cwd: string, timeoutMs: number) => Promise<{ code: number; output: string }>;

// Puts PowerShell in a Windows job that ends with it. Everything the command starts is in the job
// too, also what a launcher that has already exited left behind (taskkill /T can't find that).
const IN_JOB = [
  `try {`,
  `Add-Type -Namespace Brimtail -Name Job -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr a, string n); [DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr j, int c, byte[] i, int l); [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);'`,
  `$brimtailJob = [Brimtail.Job]::CreateJobObject([IntPtr]::Zero, $null)`,
  `$brimtailLimits = New-Object byte[] $(if ([IntPtr]::Size -eq 8) { 144 } else { 112 })`,
  `$brimtailLimits[17] = 0x20`, // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  `$null = [Brimtail.Job]::SetInformationJobObject($brimtailJob, 9, $brimtailLimits, $brimtailLimits.Length)`,
  `$null = [Brimtail.Job]::AssignProcessToJobObject($brimtailJob, (Get-Process -Id $PID).Handle)`,
  `} catch {}`, // without the job, the timeout still ends the process tree
].join("\n");

/** Runs a PowerShell command in the folder and collects its output. */
export const powershellRunner: Runner = (command, cwd, timeoutMs) =>
  new Promise((resolve) => {
    const p = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${IN_JOB}\n${command}`], { cwd, windowsHide: true });
    let out = "";
    const add = (d: Buffer) => {
      out += d.toString("utf8");
      if (out.length > 2_000_000) out = out.slice(-1_000_000);
    };
    p.stdout?.on("data", add);
    p.stderr?.on("data", add);
    const t = setTimeout(() => {
      out += `\n[Brimtail: stopped after ${Math.round(timeoutMs / 60_000)} minutes]`;
      // The tree first, while PowerShell is alive: p.kill() alone would leave what it started running.
      if (p.pid) killPids([p.pid]);
      // taskkill can fail: end PowerShell through its handle too, which also closes the job.
      p.kill();
      // Anything that still got away must not keep the run open by holding the output pipes.
      p.stdout?.destroy();
      p.stderr?.destroy();
    }, timeoutMs);
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, output: out });
    });
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: 1, output: out + String(e) });
    });
  });

const last = (re: RegExp, text: string) => {
  let m: RegExpExecArray | null;
  let v: number | null = null;
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  while ((m = g.exec(text))) v = Number(m[1]);
  return v;
};

/** Pass/fail counts from common test runners' summaries (node --test, vitest, jest, pytest, cargo). null when not printed. */
export function parseTestCounts(output: string): { passed: number | null; failed: number | null } {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  const passed = last(/(?:^|\n)\s*(?:#|ℹ)\s*pass\s+(\d+)/, text) ?? last(/(\d+)\s+passed/, text);
  const failed = last(/(?:^|\n)\s*(?:#|ℹ)\s*fail\s+(\d+)/, text) ?? last(/(\d+)\s+failed/, text);
  return { passed, failed: failed ?? (passed !== null ? 0 : null) };
}

const running = new Set<string>();

function rowToRun(r: any): HealthRun {
  return { ...r, ok: !!r.ok, summary: json(r.summary, {}) };
}

export function listHealthRuns(s: Studio, projectId: string, kind?: "tests" | "audit", limit = 20): HealthRun[] {
  return (
    kind
      ? s.db.all<any>("SELECT * FROM health_runs WHERE project_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", projectId, kind, limit)
      : s.db.all<any>("SELECT * FROM health_runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", projectId, limit)
  ).map(rowToRun);
}

/** Runs the project's tests or a dependency audit and records the result. */
export async function runHealthCheck(s: Studio, projectId: string, kind: "tests" | "audit", opts: { runner?: Runner; a?: Actx } = {}): Promise<HealthRun> {
  const a = opts.a ?? USER;
  const p = getProject(s, projectId);
  if (!p.root_path || !fs.existsSync(p.root_path)) throw invalid("This project has no folder. Link one in Projects first.");
  let command: string;
  if (kind === "tests") {
    command = getHealthConfig(s, projectId).test_command;
    if (!command) throw invalid("Set the project's test command first (Project Health → Test command)");
  } else {
    if (!fs.existsSync(path.join(p.root_path, "package.json"))) throw invalid("Dependency audit needs a package.json (npm projects only for now)");
    command = "npm audit --json";
  }
  const key = `${projectId}:${kind}`;
  if (running.has(key)) throw conflict(kind === "tests" ? "The tests are already running" : "An audit is already running");
  running.add(key);
  s.emit({ topic: "health", project_id: projectId, data: { running: kind } });
  const started = Date.now();
  try {
    const limit = Math.max(1, s.getSettings().agent_time_limit_minutes) * 60_000;
    const r = await (opts.runner ?? powershellRunner)(command, p.root_path, limit);
    let summary: Record<string, unknown>;
    let ok: boolean;
    if (kind === "tests") {
      summary = { exit_code: r.code, ...parseTestCounts(r.output) };
      ok = r.code === 0;
    } else {
      const v = parseAudit(r.output);
      summary = v ? { vulnerabilities: v } : { error: "Couldn't read npm audit's output" };
      ok = !!v;
    }
    const id = newId("hlt");
    s.db.run(
      "INSERT INTO health_runs (id, project_id, kind, command, ok, summary, output_tail, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      id, projectId, kind, command, ok ? 1 : 0, JSON.stringify(summary), r.output.slice(-8000), Date.now() - started, now(),
    );
    s.log(a, projectId, `health.${kind}`, { type: "health_run", id }, { ok, ...summary });
    if (kind === "tests" && !ok) s.notify(projectId, "health_check", "Project tests failed", `${command} exited with code ${r.code}.`, "warning");
    return rowToRun(s.db.get("SELECT * FROM health_runs WHERE id = ?", id));
  } finally {
    running.delete(key);
    s.emit({ topic: "health", project_id: projectId });
  }
}

/** The tool or browser never started, so no test ran: says nothing about the project's own quality. */
const neverRan = (r: HealthRun) =>
  !r.ok &&
  !r.summary.passed &&
  (!!r.summary.did_not_run ||
    (!!r.summary.reported_by && /\b(timed? ?out|failed|time ?out|error)\b.{0,40}\bbefore\b|\bbefore (the )?(page|game|app|first|any|loading)|(could|did)(n.t| not) (start|launch|open)|\bECONN\w+|no (browser )?(assertions|tests) (completed|ran)/i.test(String(r.summary.note ?? ""))));

/**
 * A test run an agent actually ran itself (its own shell or browser tools). Recorded as reported by
 * that agent, so it counts toward test reliability but is never mistaken for a run Brimtail did.
 */
export function recordAgentTestRun(
  s: Studio,
  projectId: string,
  input: { command: string; passed: boolean; did_not_run?: boolean; tests_passed?: number; tests_failed?: number; summary?: string; output_tail?: string },
  a: Actx,
): HealthRun {
  getProject(s, projectId);
  const command = String(input.command ?? "").trim().slice(0, 500);
  if (!command) throw invalid("Say which command or check you ran");
  const summary = {
    reported_by: a.actor,
    passed: input.tests_passed ?? null,
    failed: input.tests_failed ?? (input.passed ? 0 : null),
    note: (input.summary ?? "").slice(0, 2000),
    ...(input.did_not_run && !input.passed ? { did_not_run: true } : {}),
  };
  const id = newId("hlt");
  s.db.run(
    "INSERT INTO health_runs (id, project_id, kind, command, ok, summary, output_tail, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    id, projectId, "tests", command, input.passed ? 1 : 0, JSON.stringify(summary), String(input.output_tail ?? "").slice(-8000), 0, now(),
  );
  s.log(a, projectId, "health.tests", { type: "health_run", id }, { ok: input.passed, reported_by: a.actor });
  s.emit({ topic: "health", project_id: projectId });
  return rowToRun(s.db.get("SELECT * FROM health_runs WHERE id = ?", id));
}

export function parseAudit(output: string): Record<string, number> | null {
  try {
    const start = output.indexOf("{");
    const j = JSON.parse(output.slice(start));
    const v = j?.metadata?.vulnerabilities;
    if (!v || typeof v !== "object") return null;
    const pick = (k: string) => Number(v[k] ?? 0) || 0;
    return { critical: pick("critical"), high: pick("high"), moderate: pick("moderate"), low: pick("low"), info: pick("info") };
  } catch {
    return null;
  }
}

const pct = (n: number, d: number) => Math.round((n / d) * 100);

/** The health score and every metric behind it. */
export function projectHealth(s: Studio, projectId: string): ProjectHealth {
  const p = getProject(s, projectId);
  const metrics: HealthMetric[] = [];
  const one = (sql: string) => s.db.get<any>(sql, projectId)?.n ?? 0;

  // Test reliability: share of the last 10 recorded test runs that passed.
  const recent = listHealthRuns(s, projectId, "tests", 30);
  const testRuns = recent.filter((r) => !neverRan(r)).slice(0, 10);
  const notRun = recent.filter((r) => neverRan(r)).length;
  const lastTest = testRuns[0] ?? null;
  metrics.push({
    key: "tests",
    label: "Test reliability",
    weight: 30,
    score: testRuns.length ? pct(testRuns.filter((r) => r.ok).length, testRuns.length) : null,
    formula: "Passing runs ÷ the last 10 recorded test runs × 100 (runs Brimtail did, and runs the agents report they really ran)",
    detail: testRuns.length
      ? `${testRuns.filter((r) => r.ok).length} of the last ${testRuns.length} runs passed${testRuns.some((r) => r.summary.reported_by) ? ` (${testRuns.filter((r) => r.summary.reported_by).length} reported by the agents)` : ""}. Latest: ${lastTest!.ok ? "passed" : "failed"}${lastTest!.summary.failed ? ` (${lastTest!.summary.failed} failing)` : ""}${lastTest!.summary.reported_by ? `, reported by ${lastTest!.summary.reported_by}` : ""}.${notRun ? ` Not counted: ${notRun} attempt${notRun === 1 ? "" : "s"} where the test tool never started.` : ""}`
      : "No test runs recorded yet. Set a test command and run it (or schedule it).",
  });

  // Review coverage: completed tasks approved by someone other than the agent that did them.
  // Review tasks are the reviewing itself, so they aren't counted.
  const done = s.db.all<any>("SELECT id, assigned_agent FROM tasks WHERE project_id = ? AND status = 'completed' AND kind <> 'review'", projectId);
  const reviewed = done.filter((t) =>
    s.db.all<any>("SELECT actor, details FROM task_events WHERE task_id = ? AND kind = 'review'", t.id).some((e) => e.actor !== t.assigned_agent && json<any>(e.details, {}).verdict === "approved"),
  ).length;
  metrics.push({
    key: "reviews",
    label: "Review coverage",
    weight: 20,
    score: done.length ? pct(reviewed, done.length) : null,
    formula: "Completed tasks approved by a reviewer (the other agent or you) ÷ completed tasks × 100",
    detail: done.length ? `${reviewed} of ${done.length} completed tasks were approved in review.` : "No completed tasks yet.",
  });

  // Task completion.
  const total = one("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND status <> 'cancelled'");
  const completed = one("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND status = 'completed'");
  metrics.push({
    key: "tasks",
    label: "Task completion",
    weight: 20,
    score: total ? pct(completed, total) : null,
    formula: "Completed tasks ÷ all tasks except cancelled ones × 100",
    detail: total ? `${completed} of ${total} tasks completed.` : "No tasks yet.",
  });

  // Security: the latest dependency audit.
  const audit = listHealthRuns(s, projectId, "audit", 1)[0] ?? null;
  const v = audit?.ok ? (audit.summary.vulnerabilities as Record<string, number>) : null;
  metrics.push({
    key: "security",
    label: "Security checks",
    weight: 15,
    score: v ? Math.max(0, 100 - 25 * v.critical - 10 * v.high - 3 * v.moderate - 1 * v.low) : null,
    formula: "100 − 25 per critical − 10 per high − 3 per moderate − 1 per low vulnerability (latest npm audit), never below 0",
    detail: v
      ? `Latest audit: ${v.critical} critical, ${v.high} high, ${v.moderate} moderate, ${v.low} low.`
      : audit
        ? "The latest audit couldn't be read."
        : p.root_path && fs.existsSync(path.join(p.root_path, "package.json"))
          ? "No dependency audit run yet."
          : "Unknown: only npm projects (package.json) can be audited for now.",
  });

  // Documentation: README and docs present in the folder.
  let docs: HealthMetric = {
    key: "docs",
    label: "Documentation",
    weight: 15,
    score: null,
    formula: "README at the top of the folder = 60, README longer than 500 characters = +20, a docs folder or 3+ Markdown files = +20",
    detail: "Unknown: this project has no folder.",
  };
  if (p.root_path && fs.existsSync(p.root_path)) {
    const readme = fs.readdirSync(p.root_path).find((f) => /^readme(\.(md|txt|rst))?$/i.test(f));
    const readmeLen = readme ? fs.statSync(path.join(p.root_path, readme)).size : 0;
    let md = 0;
    let docsDir = false;
    walkProject(p.root_path, (rel) => {
      // AGENTS.md and CLAUDE.md are Brimtail's own instructions for the agents, not the project's docs.
      // Nor are the agents' own hidden folders (skills and the like).
      if (rel.startsWith(".") || rel.includes("/.")) return;
      if (/\.md$/i.test(rel) && !/^(AGENTS|CLAUDE)\.md$/i.test(rel)) md++;
      if (/^docs?\//i.test(rel)) docsDir = true;
    }, 5000);
    const score = (readme ? 60 : 0) + (readmeLen > 500 ? 20 : 0) + (docsDir || md >= 3 ? 20 : 0);
    docs = { ...docs, score, detail: `${readme ? `${readme} (${readmeLen} bytes)` : "No README"}; ${md} Markdown file${md === 1 ? "" : "s"}${docsDir ? ", a docs folder" : ""}.` };
  }
  metrics.push(docs);

  const known = metrics.filter((m) => m.score !== null);
  const knownWeight = known.reduce((n, m) => n + m.weight, 0);
  const score = knownWeight ? Math.round(known.reduce((n, m) => n + m.score! * m.weight, 0) / knownWeight) : null;

  const failing = lastTest?.summary.failed;
  const info: ProjectHealth["info"] = [
    { label: "Failing tests (latest run)", value: lastTest ? ((failing as number | null) ?? (lastTest.ok ? 0 : null)) : null, detail: lastTest ? `Run ${lastTest.created_at}` : "No runs yet" },
    { label: "Open known bugs", value: one("SELECT COUNT(*) n FROM memories WHERE project_id = ? AND category = 'known_bug' AND archived = 0 AND review_status <> 'rejected' AND NOT EXISTS (SELECT 1 FROM memory_relations r JOIN memories f ON f.category = 'bug_fix' AND ((r.from_id = f.id AND r.to_id = memories.id) OR (r.to_id = f.id AND r.from_id = memories.id)))"), detail: "Known bug memories without a linked fix" },
    { label: "Open review findings", value: one("SELECT COUNT(*) n FROM review_findings WHERE project_id = ? AND status IN ('open','disputed')"), detail: "Blocking, major and minor findings not yet resolved" },
    { label: "Tasks waiting for review", value: one("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND status = 'under_review'"), detail: "Done but not reviewed yet" },
    { label: "Artifacts waiting for review", value: one("SELECT COUNT(*) n FROM artifacts WHERE project_id = ? AND needs_review = 1 AND status IN ('in_review','changes_requested')"), detail: "Shared artifacts not approved yet" },
    {
      label: "Last snapshot",
      value: s.db.get<any>("SELECT created_at FROM snapshots WHERE project_id = ? ORDER BY created_at DESC LIMIT 1", projectId)?.created_at ?? null,
      detail: "Time Machine",
    },
  ];
  return { score, known_weight: knownWeight, metrics, info, config: getHealthConfig(s, projectId), last_runs: { tests: lastTest, audit } };
}

export function isRunning(projectId: string) {
  return { tests: running.has(`${projectId}:tests`), audit: running.has(`${projectId}:audit`) };
}
