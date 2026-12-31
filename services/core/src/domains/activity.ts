// Activity notices: what each agent does shows up in its chat conversation as a short Brimtail line
// addressed to the user. They are addressed to the user, so they never wake an agent.
import type { AgentId } from "@brimtail/shared-types";
import { SYSTEM, type Studio } from "../studio.js";
import { sendMessage } from "./messages.js";
import { getCollabSettings } from "./team.js";
import { nameOf, workerName } from "./workers.js";

const NAME: Record<AgentId, string> = { claude: "Claude", codex: "Codex" };

type Level = "key" | "all";
type Describer = (args: any, out: any, title: (taskId?: string) => string) => string | null;

const clip = (t: unknown, n = 160) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const list = (xs: unknown, n = 4) => {
  const a = Array.isArray(xs) ? xs.map((x) => (typeof x === "string" ? x : (x as any)?.name ?? "")).filter(Boolean) : [];
  return a.length ? a.slice(0, n).join(", ") + (a.length > n ? ` and ${a.length - n} more` : "") : "";
};

/** Tool → [level, sentence]. Tools that already post their own chat message (plans, reviews, handoffs, decisions) aren't here. */
const RULES: Record<string, [Level, Describer]> = {
  agent_share_capabilities: ["key", (a) => {
    const tools = list(a.tools), strengths = list(a.strengths), limits = list(a.limitations, 3);
    return `shared its skill card.${tools ? ` Tools: ${tools}.` : ""}${strengths ? ` Strengths: ${strengths}.` : ""}${limits ? ` Limits: ${limits}.` : ""} (Team → Skills)`;
  }],
  task_create: ["key", (a) => `created a task: "${clip(a.title, 120)}"${a.assigned_agent ? ` for ${NAME[a.assigned_agent as AgentId] ?? a.assigned_agent}` : ""}.`],
  task_claim: ["key", (a, _o, t) => `started working on "${t(a.task_id)}".`],
  task_complete: ["key", (a, _o, t) => `completed "${t(a.task_id)}".`],
  task_release: ["key", (a, _o, t) => `gave up "${t(a.task_id)}": ${clip(a.note)}`],
  task_transfer: ["key", (a, _o, t) => `moved "${t(a.task_id)}" to ${NAME[a.to_agent as AgentId] ?? a.to_agent}.`],
  task_self_assess: ["key", (a, _o, t) => `rated its own work on "${t(a.task_id)}" ${a.rating}/10.`],
  review_respond: ["key", (a, _o, t) => {
    const r = Array.isArray(a.responses) ? a.responses : [];
    const fixed = r.filter((x: any) => x.status === "fixed").length, disputed = r.filter((x: any) => x.status === "disputed").length;
    return `answered the review findings on "${t(a.task_id)}": ${fixed} fixed${disputed ? `, ${disputed} disputed` : ""}.`;
  }],
  handoff_accept: ["key", (a) => `accepted a handoff. ${clip(a.review_notes)}`],
  task_ask_for_help: ["key", (a, o, t) => (o?.escalated_to_user ? `couldn't get "${t(a.task_id)}" right either, so it needs your input (Team → Your decisions).` : `asked for help with "${t(a.task_id)}": ${clip(a.problem)}`)],
  concept_request_approval: ["key", (a) => `asked you to approve the look of "${clip(a.title, 120)}" (Team → Your decisions).`],
  agent_report_blocker: ["key", (a) => `is blocked: ${clip(a.description)}`],
  usage_report_limit: ["key", () => `hit a usage limit.`],
  project_update_progress: ["key", (a) => `updated the project progress: ${clip(a.progress)}`],
  memory_create: ["all", (a) => `saved a memory (${String(a.category ?? "note").replace(/_/g, " ")}): "${clip(a.title, 120)}".`],
  memory_update: ["all", (a) => `updated a memory${a.title ? `: "${clip(a.title, 120)}"` : ""}.`],
  checkpoint_save: ["all", (a) => `saved a checkpoint: ${clip(a.summary)}`],
  file_lock_acquire: ["all", (a) => `locked ${a.path}${a.reason ? ` (${clip(a.reason, 80)})` : ""}.`],
  task_update: ["all", (a, _o, t) => {
    const bits = [a.status && `status → ${String(a.status).replace(/_/g, " ")}`, typeof a.progress_pct === "number" && `${a.progress_pct}%`, a.progress && clip(a.progress, 100)].filter(Boolean);
    return bits.length ? `updated "${t(a.task_id)}": ${bits.join(", ")}.` : null;
  }],
  browser_open: ["all", (a, o) => `opened ${clip(a.page || o?.title || "the page", 80)} in the test browser${a.size ? ` (${a.size})` : ""}.`],
  browser_do: ["all", (a, o) => {
    const shots = (Array.isArray(a.steps) ? a.steps : []).filter((x: any) => x.action === "screenshot" && x.value).map((x: any) => `"${clip(x.value, 60)}"`);
    const bad = Array.isArray(o?.page?.console) ? o.page.console.length : 0;
    return `tested the page in the test browser: ${a.steps?.length ?? 0} step${a.steps?.length === 1 ? "" : "s"}${shots.length ? `, saved ${shots.join(", ")}` : ""}${o?.failed ? ". A step failed" : ""}${bad ? `. ${bad} problem${bad === 1 ? "" : "s"} in the console` : ""}.`;
  }],
  agent_report_activity: ["all", (a) => {
    if (!a.activity) return null;
    const labels: Record<string, string> = {
      waiting_for_approval: "waiting for approval",
      approaching_usage_limit: "approaching its usage limit",
      usage_limit_reached: "out of usage",
      completed: "done",
    };
    return `is ${labels[a.status] ?? a.status}: ${clip(a.activity)}`;
  }],
};

/** Post the notice for a successful tool call, if the project's setting wants it. Never throws. */
export function noteActivity(s: Studio, projectId: string, agent: AgentId, tool: string, args: unknown, out: unknown, sessionId: string | null = null) {
  try {
    const rule = RULES[tool];
    if (!rule) return;
    const level = getCollabSettings(s, projectId).chat_activity ?? "all";
    if (level === "off" || (level === "key" && rule[0] === "all")) return;
    const title = (taskId?: string) => {
      const r = taskId ? s.db.get<{ title: string }>("SELECT title FROM tasks WHERE id = ? AND project_id = ?", taskId, projectId) : undefined;
      return clip(r?.title ?? taskId ?? "a task", 120);
    };
    const text = rule[1](args ?? {}, out, title);
    if (!text) return;
    sendMessage(s, projectId, { recipient: "user", kind: "progress", body: `${nameOf(s, sessionId, agent)} ${text}`, metadata: { activity: tool, agent, ...(workerName(s, sessionId) ? { worker: workerName(s, sessionId) } : {}) }, thread_of: agent }, SYSTEM);
  } catch {
    /* a notice must never break the agent's call */
  }
}

/** "Claude started working": a run began (why it was woken), shown in its conversation. Never throws. */
export function noteRunStart(s: Studio, projectId: string, agent: AgentId, reason: string) {
  try {
    if ((getCollabSettings(s, projectId).chat_activity ?? "all") === "off") return;
    sendMessage(s, projectId, { recipient: "user", kind: "progress", body: `${NAME[agent]} started working: ${clip(reason, 140)}`, metadata: { activity: "run_start", agent }, thread_of: agent }, SYSTEM);
  } catch {}
}
