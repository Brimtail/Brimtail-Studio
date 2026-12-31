// Rule checks: Brimtail watches what each agent does through its tools and checks the rules it can
// see (it can't judge the wording of a chat reply). A miss is a strike with a short reminder; the
// rules themselves aren't sent again. At 3 strikes the agent must save a checkpoint with a summary
// and re-read the rules before it can carry on. Each agent (per project) has its own count.
// Also here: before an agent that changed something stops, it must leave a lesson or memory, and do
// what its plans still need (duties.ts). It's checked when it says it's stopping, and again when its
// run really ends (endOfRun), whatever it reported.
import { sessionLinks } from "../chatImport/links.js";
import type { AgentId } from "@brimtail/shared-types";
import { newId, now } from "../db.js";
import { conflict } from "../errors.js";
import type { Studio } from "../studio.js";
import { workerName } from "./workers.js";
import { pausedAt } from "./pause.js";
import { finalSummaryBlockers, finalSummarySent, owed, TEMP_DIR, wrappingUp } from "./duties.js";

export const STRIKE_LIMIT = 3;

/** What an agent has done in its current conversation (kept in memory). */
interface Convo {
  /** Started by Brimtail as a fresh conversation, so the start-of-session steps are expected. */
  fresh: boolean;
  contextLoaded: boolean;
  /** Skills whose instructions it already has in this conversation. */
  skills: Set<string>;
  /** Changed something (locked a file, changed Blender/Studio, a board...) since it last stopped. */
  changed: boolean;
  /** Completed a task, recorded a lesson or saved a memory since then. */
  learned: boolean;
  /** Already asked once to finish its duties before stopping. */
  askedToStop: boolean;
  lastMessages: { body: string; at: number }[];
  /** The user's own connected chat: files it changed without a task. */
  small: Map<string, number>;
}
const CONVOS = new WeakMap<Studio, Map<string, Convo>>();
function convo(s: Studio, sessionId: string): Convo {
  let m = CONVOS.get(s);
  if (!m) CONVOS.set(s, (m = new Map()));
  let c = m.get(sessionId);
  if (!c) m.set(sessionId, (c = { fresh: false, contextLoaded: false, skills: new Set(), changed: false, learned: false, askedToStop: false, lastMessages: [], small: new Map() }));
  return c;
}

/** A new CLI conversation began (Brimtail started the agent fresh). */
export function newConversation(s: Studio, sessionId: string) {
  CONVOS.get(s)?.delete(sessionId);
  convo(s, sessionId).fresh = true;
}

/** The agent is about to get a skill's instructions: true if it already has them in this conversation. */
export function hasSkillText(s: Studio, sessionId: string, key: string): boolean {
  const c = convo(s, sessionId);
  if (c.skills.has(key)) return true;
  c.skills.add(key);
  return false;
}

/** Called when Brimtail saw a change outside the Brimtail tools (Blender, Studio). */
export function noteChange(s: Studio, sessionId: string | null) {
  if (sessionId) convo(s, sessionId).changed = true;
}

const CHANGE_TOOLS = new Set(["file_lock_acquire", "canvas_create", "canvas_update", "canvas_add_card", "artifact_share"]);
const LEARN_TOOLS = new Set(["task_complete", "lesson_record", "memory_create", "memory_update", "handoff_create", "playbook_save"]);
const CONTEXT_TOOLS = new Set(["session_start", "project_get_context", "project_get_updates", "session_whoami"]);
/** Tools allowed while an agent with 3 strikes is catching up. */
const CATCH_UP = new Set(["checkpoint_save", "rules_reread", "session_start", "tools_find", "session_whoami", "agent_report_activity", "agent_read_inbox", "message_get", "project_get_context", "project_get_updates", "task_get_queue", "task_get", "memory_search", "memory_get", "brimtail_sync", "brimtail_check", "brimtail_help"]);
const VAGUE = /^(notes?|update|updates|test|tests|todo|misc|stuff|info|memory|fix|fixes|changes?|work|progress|untitled|new memory)\b\W*$/i;

type Ctx = { projectId: string; agentId: AgentId; sessionId: string };

function state(s: Studio, projectId: string, agent: string) {
  return (
    s.db.get<{ count: number; needs_checkpoint: number; needs_rules: number }>("SELECT count, needs_checkpoint, needs_rules FROM agent_strikes WHERE project_id = ? AND agent = ?", projectId, agent) ?? {
      count: 0,
      needs_checkpoint: 0,
      needs_rules: 0,
    }
  );
}

/** Records a strike (every miss counts); returns the reminder the agent gets. */
export function strike(s: Studio, ctx: Ctx, rule: string, detail: string): string {
  s.db.run("INSERT INTO rule_strikes (id, project_id, agent, rule, detail, created_at) VALUES (?,?,?,?,?,?)", newId("stk"), ctx.projectId, ctx.agentId, rule, detail.slice(0, 500), now());
  s.db.run(
    "INSERT INTO agent_strikes (project_id, agent, count) VALUES (?,?,1) ON CONFLICT(project_id, agent) DO UPDATE SET count = count + 1",
    ctx.projectId,
    ctx.agentId,
  );
  const n = state(s, ctx.projectId, ctx.agentId).count;
  s.log({ actor: "system", sessionId: null }, ctx.projectId, "rules.strike", null, { agent: ctx.agentId, rule, count: n });
  s.emit({ topic: "managed", project_id: ctx.projectId });
  if (n >= STRIKE_LIMIT) {
    s.db.run("UPDATE agent_strikes SET needs_checkpoint = 1, needs_rules = 1 WHERE project_id = ? AND agent = ?", ctx.projectId, ctx.agentId);
    return `Strike ${n}/${STRIKE_LIMIT} (${detail}). That's ${STRIKE_LIMIT}: before anything else, save a checkpoint (checkpoint_save) with a short summary of where you are, then call rules_reread and read the rules again. Other tools are paused until then.`;
  }
  return `Strike ${n}/${STRIKE_LIMIT}: ${detail} Follow the rules you were given at the start of this conversation.`;
}

/** Files a browser test leaves behind: only allowed in the temp folder Brimtail empties. */
const TEST_JUNK = /(^|\/)[^/]*(user-?data|(browser|chrome|edge|firefox|quiz|test)[-_.]?profile|playwright-report|test-results)[^/]*(\/|$)/i;

/** Has this agent rated its work on the task (since it last changed hands)? */
function hasRated(s: Studio, taskId: string, agent: string): boolean {
  return !!s.db.get(
    "SELECT 1 FROM task_events WHERE task_id = ?1 AND kind = 'self_assessment' AND actor = ?2 AND rowid > COALESCE((SELECT MAX(rowid) FROM task_events WHERE task_id = ?1 AND kind = 'transfer'), 0)",
    taskId,
    agent,
  );
}

const SAYS_UNCHECKED = /not (been |yet )?(checked|tested|verified|heard|listened)|unverified|unchecked/i;

/** Before a tool runs, once its arguments are known: things the rules never allow. */
export function beforeTool(s: Studio, ctx: Ctx, tool: string, args: any) {
  if (tool === "file_lock_acquire") {
    const p = String(args?.path ?? "").replace(/\\/g, "/");
    if (TEST_JUNK.test(p) && !p.toLowerCase().startsWith(`${TEMP_DIR}/`)) throw conflict(`Throwaway test files go in ${TEMP_DIR}/ (Brimtail empties it for you), not in the project itself: use ${TEMP_DIR}/${p.split("/").pop()} instead.`);
  }
  // Its own rating comes before it lets go of the work: sent for review, completed, or passed on for help.
  if (["agent_request_review", "task_complete", "task_ask_for_help"].includes(tool)) {
    const t = s.db.get<{ kind: string; status: string; assigned_agent: string | null }>("SELECT kind, status, assigned_agent FROM tasks WHERE id = ? AND project_id = ?", String(args?.task_id ?? ""), ctx.projectId);
    if (t && t.kind !== "review" && t.assigned_agent === ctx.agentId && ["in_progress", "testing"].includes(t.status) && !hasRated(s, args.task_id, ctx.agentId))
      throw conflict("Rate your work first: task_self_assess, 1-10, honestly (a low rating is fine, also when you're stuck). Then call this again.");
  }
  if (tool === "agent_send_message" && args?.kind === "completion" && args?.recipient !== "claude" && args?.recipient !== "codex") {
    const missing = finalSummaryBlockers(s, ctx.projectId);
    if (missing.length) throw conflict(`Not sent: the final summary comes last. Still missing:\n${missing.map((d) => `- ${d.text}`).join("\n")}`);
    if (wrappingUp(s, ctx.projectId) && !SAYS_UNCHECKED.test(String(args.body ?? "")))
      throw conflict('Not sent: end it with one honest line that starts with "Not checked:", naming what neither of you could check yourselves (for example how the sound sounds, a real phone, another browser), or "Not checked: nothing". Then send it again.');
  }
}

/** Before a tool runs: an agent at 3 strikes can only catch up. */
export function gate(s: Studio, ctx: Ctx, tool: string) {
  const st = state(s, ctx.projectId, ctx.agentId);
  if (!st.needs_checkpoint && !st.needs_rules) return;
  if (CATCH_UP.has(tool)) return;
  throw conflict(
    `You have ${STRIKE_LIMIT} rule strikes. First ${st.needs_checkpoint ? "save a checkpoint (checkpoint_save) with a summary of where you are, then " : ""}${st.needs_rules ? "call rules_reread and read the rules again" : ""}. Then carry on.`,
  );
}

/** The catch-up steps after 3 strikes. Both done: the count starts again from 0. */
export function caughtUp(s: Studio, ctx: Ctx, step: "checkpoint" | "rules") {
  s.db.run(`UPDATE agent_strikes SET ${step === "checkpoint" ? "needs_checkpoint" : "needs_rules"} = 0 WHERE project_id = ? AND agent = ?`, ctx.projectId, ctx.agentId);
  const st = state(s, ctx.projectId, ctx.agentId);
  if (!st.needs_checkpoint && !st.needs_rules && st.count >= STRIKE_LIMIT) {
    s.db.run("UPDATE agent_strikes SET count = 0 WHERE project_id = ? AND agent = ?", ctx.projectId, ctx.agentId);
    s.emit({ topic: "managed", project_id: ctx.projectId });
  }
}

/**
 * After a tool ran: track the conversation and check the rules Brimtail can see. Returns reminders
 * for the agent (empty when it followed the rules).
 */
export function afterTool(s: Studio, ctx: Ctx, tool: string, args: any): string[] {
  const c = convo(s, ctx.sessionId);
  const out: string[] = [];
  const hit = (rule: string, detail: string) => {
    const r = strike(s, ctx, rule, detail);
    if (r) out.push(r);
  };
  if (CONTEXT_TOOLS.has(tool)) c.contextLoaded = true;

  // Start of a fresh conversation: load the project first.
  if (c.fresh && !c.contextLoaded && (CHANGE_TOOLS.has(tool) || tool === "task_claim" || tool === "task_create"))
    hit("session_start", "You started working before loading the project (session_start).");

  // Editing without a claimed task.
  let small = false;
  if (tool === "file_lock_acquire") {
    const owns = s.db.get("SELECT 1 FROM tasks WHERE project_id = ? AND owner_session_id = ? AND status IN ('in_progress','under_review','testing')", ctx.projectId, ctx.sessionId);
    // Not edits to the project: throwaway test files, and a reviewer's own screenshots and logs.
    const p = String(args?.path ?? "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    const reviewing = () => !!s.db.get("SELECT 1 FROM tasks WHERE project_id = ? AND status = 'under_review' AND assigned_agent <> ?", ctx.projectId, ctx.agentId);
    const free = p === TEMP_DIR || p.startsWith(`${TEMP_DIR}/`) || (/\.(png|jpe?g|webp|gif|log|txt)$/.test(p) && reviewing());
    // The user's own connected chat may do small things (two files in ten minutes at most) without the paperwork.
    if (!owns && !free && sessionLinks(s, ctx.sessionId).length) {
      for (const [file, at] of c.small) if (Date.now() - at > 10 * 60_000) c.small.delete(file);
      small = c.small.set(p, Date.now()).size <= 2;
    }
    if (!owns && !free && !small) hit("claim_first", "You locked files to edit without a claimed task: claim (or create) the task first.");
  }

  // Memories: a title someone can find (duplicates are caught when it's saved).
  if (tool === "memory_create") {
    const title = String(args?.title ?? "").trim();
    if (title && (title.split(/\s+/).length < 3 || VAGUE.test(title))) hit("memory_title", `"${title}" is too vague for a memory title: make it specific and searchable.`);
  }

  // The same message twice.
  if (tool === "agent_send_message") {
    const body = String(args?.body ?? "").trim();
    const t = Date.now();
    c.lastMessages = c.lastMessages.filter((m) => t - m.at < 15 * 60_000);
    if (body && c.lastMessages.some((m) => m.body === body)) hit("duplicate_message", "You sent the same message twice: send one message per update.");
    c.lastMessages.push({ body, at: t });
  }

  if (tool === "agent_send_message" && args?.kind === "completion" && args?.recipient !== "claude" && args?.recipient !== "codex") finalSummarySent(s, ctx.projectId);

  // Drawing the plan's board (which Brimtail asks for) is planning: there is no lesson in it yet.
  if (CHANGE_TOOLS.has(tool) && !tool.startsWith("canvas_") && !small) c.changed = true;
  if (LEARN_TOOLS.has(tool) || (tool === "agent_request_review" && args?.what_worked)) c.learned = true;
  return out;
}

const LEAVE_LESSON = "You changed things but left nothing to learn from. Complete the task with what worked and what didn't (task_complete), or record a lesson (lesson_record), and save any memory worth keeping.";

/** What this agent still has to do before it may stop. */
function unfinished(s: Studio, ctx: Ctx, since?: string): { rule: string; text: string }[] {
  const c = convo(s, ctx.sessionId);
  return [...(c.changed && !c.learned ? [{ rule: "leave_a_lesson", text: LEAVE_LESSON }] : []), ...(workerName(s, ctx.sessionId) ? [] : owed(s, ctx.projectId, ctx.agentId, since))];
}

function stopped(s: Studio, ctx: Ctx) {
  const c = convo(s, ctx.sessionId);
  c.changed = false;
  c.learned = false;
  c.small.clear();
  c.askedToStop = false;
}

/**
 * Before an agent stops (reports idle or done): it's asked once to do what's still missing. The
 * second time it may stop; anything still missing then is a strike when its run ends (or right
 * away in a session Brimtail didn't start, where there's no run to check).
 */
export function beforeStop(s: Studio, ctx: Ctx, status: string): string[] {
  if (!["idle", "completed", "waiting_for_approval"].includes(status)) return [];
  if (pausedAt(s, ctx.projectId)) return []; // you paused: it stops now, and does the rest after Resume
  const c = convo(s, ctx.sessionId);
  const missing = unfinished(s, ctx);
  if (!missing.length) {
    stopped(s, ctx);
    return [];
  }
  if (!c.askedToStop) {
    c.askedToStop = true;
    throw conflict(`Before you stop:\n${missing.map((d) => `- ${d.text}`).join("\n")}\nThen report ${status} again.`);
  }
  if (s.db.get("SELECT 1 FROM managed_runs WHERE session_id = ? AND status = 'running'", ctx.sessionId)) return [];
  stopped(s, ctx);
  return [strike(s, ctx, missing[0].rule, `You stopped without this: ${missing.map((d) => d.text).join(" ")}`)];
}

/**
 * An agent's run really ended. Reporting "working", or nothing at all, doesn't get around the
 * checks: whatever is still missing is a strike. `unlocked` = files it changed without locking them.
 */
export function endOfRun(s: Studio, ctx: Ctx, unlocked: string[] = [], since?: string): string[] {
  // You paused it, so it couldn't finish. What's missing isn't its fault, and is checked again at the
  // end of its next run (what it changed is remembered).
  const paused = !!pausedAt(s, ctx.projectId);
  const missing = paused ? [] : unfinished(s, ctx, since);
  // One run, one strike, however long the list is.
  const out = missing.length ? [strike(s, ctx, missing[0].rule, `You ended your run without this: ${missing.map((d) => d.text).join(" ")}`)] : [];
  if (unlocked.length) out.push(strike(s, ctx, "lock_first", `You changed files without locking them first (file_lock_acquire): ${unlocked.slice(0, 5).join(", ")}.`));
  if (!paused) stopped(s, ctx);
  return out;
}

/** Agent Monitor: each agent's strikes in this project. */
export function strikeSummary(s: Studio, projectId: string) {
  return (["claude", "codex"] as AgentId[]).map((agent) => ({
    agent,
    ...state(s, projectId, agent),
    recent: s.db.all<any>("SELECT rule, detail, created_at FROM rule_strikes WHERE project_id = ? AND agent = ? ORDER BY created_at DESC LIMIT 5", projectId, agent),
    total: s.db.get<{ n: number }>("SELECT COUNT(*) n FROM rule_strikes WHERE project_id = ? AND agent = ?", projectId, agent)?.n ?? 0,
  }));
}
