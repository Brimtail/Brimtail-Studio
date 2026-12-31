// Methods the desktop UI (the user) can call. Authenticated with the per-launch admin secret.
import * as chats from "./domains/chatRecords.js";
import * as locked from "./domains/lockedNotes.js";
import { MEMORY_TEMPLATES } from "@brimtail/shared-types";
import { openInVsCode } from "./domains/vscode.js";
import { agentAbilities } from "./abilities.js";
import { semanticStatus } from "./embeddings.js";
import { installSearchAi, SEARCH_AI_PAGE, searchAi } from "./searchAi.js";
import { agentSetup, getSignIn, openSignIn, stopSignIn } from "./domains/signIn.js";
import * as health from "./domains/memoryHealth.js";
import { claudeModelOptions, codexModelOptionsNow } from "./modelOptions.js";
import type { AgentId } from "@brimtail/shared-types";
import { AGENT_IDS } from "@brimtail/shared-types";
import { invalid } from "./errors.js";
import { SYSTEM, USER, type Studio } from "./studio.js";
import { setStopped, stoppedAt } from "./domains/pause.js";
import { agentNow } from "./domains/agentStatus.js";
import * as proj from "./domains/projects.js";
import * as mem from "./domains/memories.js";
import * as tasks from "./domains/tasks.js";
import * as msg from "./domains/messages.js";
import * as hand from "./domains/handoffs.js";
import * as usage from "./domains/usage.js";
import * as locks from "./domains/locks.js";
import * as integ from "./domains/integrations.js";
import * as ws from "./domains/workspace.js";
import * as graph from "./domains/graph.js";
import { toolList } from "./agentApi.js";
import { cancelPlanNow, getCoordinator, updateManagedSettings } from "./managed.js";
import * as backup from "./backup.js";
import * as art from "./domains/artifacts.js";
import * as snap from "./domains/snapshots.js";
import * as phealth from "./domains/health.js";
import * as jobs from "./domains/jobs.js";
import { analytics } from "./domains/analytics.js";
import * as pb from "./domains/playbooks.js";
import * as upd from "./domains/appUpdates.js";
import * as preview from "./domains/preview.js";
import * as pageServer from "./domains/pageServer.js";
import * as updates from "./domains/cliUpdates.js";
import { getDetected, refreshDetected } from "./cliIntrospect.js";
import * as team from "./domains/team.js";
import { removeRulesFiles, rulesStatus, writeRulesFiles } from "./rulesFile.js";
import { readClaudeUsage, readCodexUsage } from "./usageReaders.js";
import { mcpConfigSnippets, writeClaudeProjectConfig, writeCodexProjectConfig } from "./mcpConfig.js";
import * as learn from "./domains/learning.js";
import * as vault from "./domains/vault.js";
import * as lib from "./domains/library.js";
import * as bridges from "./bridges.js";
import * as computer from "./computer.js";
import * as setup from "./domains/setup.js";
import * as rules from "./domains/ruleSets.js";
import * as skills from "./domains/skills.js";
import { skillReport } from "./skillReport.js";
import { DEFAULT_SITES, cleanSites } from "./sites.js";
import { browserStatus, closeAllBrowsers, userCloseBrowser } from "./testBrowser.js";
import { strikeSummary } from "./domains/ruleCheck.js";
import { chats as importedChats, readLinked, searchChats } from "./chatImport/engine.js";
import { notes, stopNotes } from "./chatImport/notes.js";
import { fileAdmin } from "./chatImport/files.js";
import { connectAdmin } from "./chatImport/connect.js";
import { commandAdmin } from "./chatImport/commands.js";

type P = any;
const need = (p: P, k: string) => {
  if (p?.[k] === undefined || p?.[k] === null || p?.[k] === "") throw invalid(`Missing parameter ${k}`);
  return p[k];
};

/** Projects in which Brimtail starts the agents by itself. */
const managedProjects = (s: Studio) =>
  s.db.all<{ id: string }>("SELECT id FROM projects WHERE status = 'active' AND json_extract(settings, '$.managed.enabled') = 1").map((p) => p.id);

/** A line in the project's chat from Brimtail that wakes nobody. */
function say(s: Studio, projectId: string, body: string) {
  try {
    msg.sendMessage(s, projectId, { recipient: null, kind: "progress", body, metadata: { no_wake: true, emergency_stop: true } }, SYSTEM);
  } catch (e) {
    console.error("[core] couldn't post the emergency stop note:", e);
  }
}

export function emergencyStop(s: Studio) {
  stopNotes(s);
  s.updateSettings({ halted: true }, USER);
  computer.endUse(s, {}, "emergency stop"); // the mouse and keyboard first
  closeAllBrowsers(s);
  // Held until you send a message, also after the stop is lifted (domains/pause.ts).
  const held = managedProjects(s);
  for (const id of held) setStopped(s, id, true);
  const killed = ws.killAllProcesses() + (getCoordinator()?.stopAll() ?? 0) + preview.stopAllPreviews();
  proj.setAgentSessionsStatus(s, null, "paused");
  s.log(USER, null, "emergency.stop", null, { killed_processes: killed });
  for (const id of held) say(s, id, "Emergency stop: you stopped both agents. Lift the stop at the top of the window when you're ready.");
  s.emit({ topic: "halt", project_id: null, data: { halted: true } });
  return { halted: true, killed_processes: killed };
}

export function resume(s: Studio) {
  s.updateSettings({ halted: false }, USER);
  proj.setAgentSessionsStatus(s, null, "idle");
  s.log(USER, null, "emergency.resume", null);
  for (const id of managedProjects(s)) if (stoppedAt(s, id)) say(s, id, "The emergency stop is lifted. Stopped by you: the agents stay stopped until you send them a message here. Say what went wrong and what they should do next.");
  s.emit({ topic: "halt", project_id: null, data: { halted: false } });
  return { halted: false };
}

/** The Overview's "what are my agents doing, what's stopping them, what happens next". */
function missionControl(s: Studio, projectId: string) {
  const one = (sql: string, ...a: any[]) => s.db.get<any>(sql, projectId, ...a)?.n ?? 0;
  type Item = { title: string; detail: string; page: string; arg?: string; tone: "red" | "yellow" | "purple" | "blue" };
  const attention: Item[] = [];
  // (A review you have to do is listed by itself below, not counted here as well.)
  const decisions = one(
    "SELECT COUNT(*) n FROM decisions d WHERE project_id = ? AND status = 'open' AND NOT (COALESCE(ref_type, '') = 'task_review' AND ref_id IN (SELECT id FROM tasks WHERE project_id = d.project_id AND status = 'under_review' ORDER BY updated_at LIMIT 5))",
  );
  if (decisions) attention.push({ title: `${decisions} decision${decisions === 1 ? "" : "s"} waiting for you`, detail: "The agents need your answer to continue", page: "team", tone: "purple" });
  const coord = getCoordinator();
  const st = coord?.state(projectId);
  if (stoppedAt(s, projectId) && !s.isHalted()) attention.push({ title: "The agents are waiting for a message from you", detail: "You used Emergency stop. They only continue when you tell them to, in Agent Chat", page: "chat", tone: "yellow" });
  if (st?.loop_paused) attention.push({ title: "Managed mode paused by the loop breaker", detail: st.loop_paused, page: "monitor", tone: "red" });
  for (const ag of AGENT_IDS) {
    const reason = st?.agents[ag]?.paused_reason;
    if (reason && /waiting for you/.test(reason)) attention.push({ title: `${ag === "claude" ? "Claude" : "Codex"} needs you`, detail: reason, page: "monitor", tone: "red" });
  }
  for (const t of s.db.all<any>("SELECT id, title FROM tasks WHERE project_id = ? AND status = 'blocked' ORDER BY updated_at DESC LIMIT 5", projectId))
    attention.push({ title: `Blocked: ${t.title}`, detail: "Open the task to see why", page: "tasks", arg: t.id, tone: "red" });
  for (const t of s.db.all<any>("SELECT id, title, assigned_agent FROM tasks WHERE project_id = ? AND status = 'under_review' ORDER BY updated_at LIMIT 5", projectId))
  {
    const reviewer = t.assigned_agent === "claude" ? "codex" : t.assigned_agent === "codex" ? "claude" : null;
    const you = !reviewer || !!team.userMustReview(s, projectId, reviewer);
    const back = !you && team.unavailableReason(s, projectId, reviewer!) ? team.reviewerBackAt(s, projectId, reviewer!) : null;
    attention.push({ title: `Review waiting: ${t.title}`, detail: you ? "You review this one: open it and press Approve or Request changes" : `${reviewer === "claude" ? "Claude" : "Codex"} ${back ? `reviews it when its usage is back (${new Date(back).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })})` : "has to review it"}`, page: "tasks", arg: t.id, tone: you ? "purple" : "blue" });
  }
  const arts = one("SELECT COUNT(*) n FROM artifacts WHERE project_id = ? AND needs_review = 1 AND status IN ('in_review','changes_requested')");
  if (arts) attention.push({ title: `${arts} artifact${arts === 1 ? "" : "s"} waiting for review`, detail: "Shared for a decision and not approved yet", page: "artifacts", tone: "blue" });
  const handoffs = one("SELECT COUNT(*) n FROM handoffs WHERE project_id = ? AND status = 'pending'");
  if (handoffs) attention.push({ title: `${handoffs} handoff${handoffs === 1 ? "" : "s"} not yet accepted`, detail: "The receiving agent hasn't validated it yet", page: "monitor", tone: "yellow" });
  // Only nag while "Agent-written memories need my review" is on; the Memory Vault still lists them either way.
  const review = s.getSettings().require_memory_review ? one("SELECT COUNT(*) n FROM memories WHERE project_id = ? AND review_status = 'pending_review' AND archived = 0") : 0;
  if (review) attention.push({ title: `${review} memor${review === 1 ? "y" : "ies"} awaiting review`, detail: "Approve or reject them in bulk in the Memory Vault", page: "memory", tone: "yellow" });

  for (const u of updates.cliUpdates())
    if (u.outdated) attention.push({ title: `${u.agent === "claude" ? "Claude Code" : "Codex"} is out of date`, detail: `You have ${u.installed}, the newest is ${u.latest}. Press Update in Agent Monitor.`, page: "monitor", tone: "yellow" });

  const plan = s.db.get<any>("SELECT id, title, created_task_ids FROM plans WHERE project_id = ? AND status = 'agreed' ORDER BY updated_at DESC LIMIT 1", projectId);
  let milestone: { title: string; done: number; total: number } | null = null;
  if (plan) {
    const ids: string[] = JSON.parse(plan.created_task_ids || "[]");
    const done = ids.length ? s.db.get<any>(`SELECT COUNT(*) n FROM tasks WHERE id IN (${ids.map(() => "?").join(",")}) AND status = 'completed'`, ...ids)?.n ?? 0 : 0;
    milestone = { title: plan.title, done, total: ids.length };
  } else {
    const m = s.db.get<any>("SELECT milestone FROM tasks WHERE project_id = ? AND milestone IS NOT NULL AND status NOT IN ('completed','cancelled','failed') GROUP BY milestone ORDER BY MAX(updated_at) DESC LIMIT 1", projectId);
    if (m) milestone = { title: m.milestone, done: one("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND milestone = ? AND status = 'completed'", m.milestone), total: one("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND milestone = ?", m.milestone) };
  }
  const recentDone = s.db.all<any>("SELECT id, title, assigned_agent, updated_at FROM tasks WHERE project_id = ? AND status = 'completed' ORDER BY updated_at DESC LIMIT 5", projectId);
  const nextUp = s.db.all<any>(
    `SELECT id, title, assigned_agent, status, priority FROM tasks WHERE project_id = ? AND status IN ('assigned','planned','in_progress','testing')
      ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'testing' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,
               CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, created_at LIMIT 5`,
    projectId,
  );
  // One card per agent: the most telling session state, what it's doing, and its usage.
  const agents = AGENT_IDS.map((ag) => {
    const sessions = proj.listSessions(s, projectId).filter((x) => x.status === "authorized" && x.agent_id === ag && !x.worker);
    const u = usage.usageStatus(s, ag);
    const run = st?.agents[ag];
    const states = sessions.map((x) => ({ x, ...agentNow(s, x, { running: !!run?.running && x.managed, queued: !!run?.queued && x.managed }) }));
    const RANK = ["running", "stopped", "paused", "active", "usage_limited", "awaiting_review", "stale", "idle", "disconnected"];
    states.sort((p, q) => RANK.indexOf(p.state) - RANK.indexOf(q.state));
    const best = states[0];
    return {
      agent: ag,
      state: best?.state ?? (u.level === "limit_reached" ? "usage_limited" : "disconnected"),
      doing: best?.doing ?? "No session in this project",
      // Already said by the status itself when you stopped or paused it.
      workers: (st?.workers ?? []).filter((w) => w.agent === ag),
      paused: best?.state === "stopped" || best?.state === "paused" ? null : run?.paused_reason ?? null,
      usage: u,
    };
  });
  return { attention, milestone, recent_done: recentDone, next_up: nextUp, agents };
}

export const ADMIN: Record<string, (s: Studio, p: P) => unknown> = {
  ...importedChats.admin,
  ...notes.admin,
  ...fileAdmin,
  ...connectAdmin,
  ...commandAdmin,
  "links.read": (s, p) => readLinked(s, p.project_id, p.id ?? null, { after: p.after, around: p.around, limit: p.limit }),
  "links.search": (s, p) => searchChats(s, p.project_id, String(p.query ?? ""), { link: p.id, limit: 50 }),
  // app
  "app.info": (s) => ({ data_dir: s.dataDir, version: upd.APP_VERSION, node: process.versions.node, sqlite: process.versions.sqlite }),
  "search_ai.get": (s) => searchAi(s),
  "search_ai.install": (s) => (void installSearchAi(s).catch(() => {}), searchAi(s)),
  "search_ai.open": () => (upd.openInBrowser(SEARCH_AI_PAGE), { ok: true }),
  "credits.open": (_s, p) => {
    const url = String(need(p, "url"));
    if (!/^https:\/\/[\w./@%~+#?=&-]+$/.test(url)) throw invalid("That isn't a web page");
    upd.openInBrowser(url);
    return { ok: true };
  },
  "agents.setup": () => agentSetup(),
  "agents.sign_in": (s, p) => openSignIn(s, need(p, "agent"), p.window === true),
  "agents.sign_in_state": () => getSignIn(),
  "agents.sign_in_cancel": (s) => {
    stopSignIn();
    s.emit({ topic: "integrations", project_id: null });
    return { ok: true };
  },
  "updates.get": () => upd.appUpdate(),
  "updates.check": (s) => upd.checkAppUpdate(s),
  "updates.open": () => upd.openAppPage(),
  "settings.get": (s) => s.getSettings(),
  "settings.update": (s, p) => s.updateSettings(need(p, "patch")),
  "browser.status": (s, p) => browserStatus(s, p.project_id, p.picture !== false),
  "browser.close": (s, p) => userCloseBrowser(s, p.project_id, p.agent),
  "emergency.stop": (s) => emergencyStop(s),
  "emergency.resume": (s) => resume(s),
  "overview.get": (s, p) => {
    const projectId = need(p, "project_id");
    return {
      counts: {
        memories: s.db.get<any>("SELECT COUNT(*) n FROM memories WHERE project_id = ? AND archived = 0", projectId)?.n ?? 0,
        pending_review: s.db.get<any>("SELECT COUNT(*) n FROM memories WHERE project_id = ? AND review_status = 'pending_review'", projectId)?.n ?? 0,
        tasks_open: s.db.get<any>("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND status NOT IN ('completed','cancelled','failed')", projectId)?.n ?? 0,
        tasks_done: s.db.get<any>("SELECT COUNT(*) n FROM tasks WHERE project_id = ? AND status = 'completed'", projectId)?.n ?? 0,
        sessions: s.db.get<any>("SELECT COUNT(*) n FROM sessions WHERE project_id = ? AND status = 'authorized'", projectId)?.n ?? 0,
        messages_unread: msg.unreadCount(s, projectId, "user"),
        handoffs_pending: s.db.get<any>("SELECT COUNT(*) n FROM handoffs WHERE project_id = ? AND status = 'pending'", projectId)?.n ?? 0,
        locks: s.db.get<any>("SELECT COUNT(*) n FROM file_locks WHERE project_id = ?", projectId)?.n ?? 0,
      },
      task_status: s.db.all("SELECT status, COUNT(*) n FROM tasks WHERE project_id = ? GROUP BY status", projectId),
      usage: AGENT_IDS.map((a) => usage.usageStatus(s, a)),
      recent: s.listActivity({ projectId, limit: 12 }),
      ...missionControl(s, projectId),
    };
  },

  // projects & sessions
  "projects.list": (s, p) => proj.listProjects(s, !!p?.include_archived),
  "projects.get": (s, p) => proj.getProject(s, need(p, "id")),
  "projects.create": (s, p) => {
    const { rule_set_id, own, library, ...input } = p ?? {};
    /** What the project may do with the shared library, chosen in the New project window (off if not). */
    const access = (id: string) => void (library && library !== "off" && lib.setAccess(s, id, library));
    if (own) {
      // "Create your own" kind: its rules and setup list are made with the project, or neither is.
      return s.db.tx(() => {
        const set = rules.saveRuleSet(s, { name: need(own, "name"), description: own.description, parent_id: own.parent_id, sections: own.sections ?? [] });
        setup.saveSetup(s, set.id, own.setup ?? []);
        const project = proj.createProject(s, input);
        rules.setProjectRuleSet(s, project.id, set.id);
        setup.setProjectSetup(s, project.id, { hidden: false });
        access(project.id);
        return proj.getProject(s, project.id);
      });
    }
    return s.db.tx(() => {
      const project = proj.createProject(s, input);
      setup.setProjectSetup(s, project.id, { hidden: false });
      // The rule set you picked for it (Base if none).
      if (rule_set_id) rules.setProjectRuleSet(s, project.id, rule_set_id);
      access(project.id);
      return proj.getProject(s, project.id);
    });
  },
  "strikes.get": (s, p) => strikeSummary(s, need(p, "project_id")),
  "skills.import": (s, p) => skills.importSkills(s, need(p, "folder")),
  "skills.list": (s, p) => skills.listSkills(s, { query: p.query, projectId: p.project_id }),
  "skills.delete": (s, p) => (skills.deleteSkill(s, need(p, "id")), { ok: true }),
  "skills.suggest": (s, p) => skills.suggestSkills(s, need(p, "project_id")).map((k) => k.id),
  "skills.review": (s, p) => skills.reviewSkill(s, need(p, "id"), !!p.ok),
  "skills.report": (s, p) => skillReport(s, need(p, "id")),
  "sites.get": (s) => ({ builtin: DEFAULT_SITES, yours: cleanSites(s.getSettings().allowed_sites), codex_network: !!s.getSettings().codex_network }),
  "sites.set": (s, p) => {
    s.updateSettings({ allowed_sites: cleanSites(need(p, "sites")) });
    return { yours: s.getSettings().allowed_sites };
  },
  "skills.set_project": (s, p) => skills.setProjectSkills(s, need(p, "project_id"), need(p, "ids"), !!p.on),
  "rules.list": (s) => rules.listRuleSets(s).map((r) => ({ ...r, setup: setup.setupFor(s, r.id) })),
  "rules.setup_save": (s, p) => setup.saveSetup(s, need(p, "id"), need(p, "items")),
  "setup.get": (s, p) => setup.projectSetup(s, need(p, "project_id")),
  "setup.set": (s, p) => setup.setProjectSetup(s, need(p, "project_id"), { key: p.key, done: p.done, hidden: p.hidden }),
  "rules.get": (s, p) => ({ ...rules.getRuleSet(s, need(p, "id")), resolved: rules.resolveSections(s, need(p, "id")), setup: setup.ownSetup(s, need(p, "id")) }),
  "rules.save": (s, p) => rules.saveRuleSet(s, { id: p.id, name: need(p, "name"), description: p.description, parent_id: p.parent_id, sections: need(p, "sections") }),
  // The Edit screen of a kind of project: its name, rules and setup list are saved together, or none is.
  "rules.save_kind": (s, p) =>
    s.db.tx(() => {
      const cur = rules.getRuleSet(s, need(p, "id"));
      const set = rules.saveRuleSet(s, { id: cur.id, name: need(p, "name"), description: p.description ?? cur.description, parent_id: cur.parent_id, sections: need(p, "sections") });
      setup.saveSetup(s, cur.id, need(p, "setup"));
      return set;
    }),
  "rules.reset": (s, p) => {
    const r = rules.resetRuleSet(s, need(p, "id"));
    setup.resetSetup(s, r.id);
    return r;
  },
  "rules.delete": (s, p) => (rules.deleteRuleSet(s, need(p, "id")), { ok: true }),
  "rules.project": (s, p) => ({ rule_set_id: rules.projectRuleSetId(s, need(p, "project_id")), text: rules.renderRules(s, need(p, "project_id")) }),
  "rules.set_project": (s, p) => rules.setProjectRuleSet(s, need(p, "project_id"), need(p, "id")),
  "projects.update": (s, p) => proj.updateProject(s, need(p, "id"), need(p, "patch")),
  "projects.delete": (s, p) => {
    const project = proj.getProject(s, need(p, "id"));
    if (p.confirm_name !== project.name) throw invalid("Type the project name exactly to confirm deletion");
    proj.deleteProject(s, project.id);
    return { ok: true };
  },
  "sessions.list": (s, p) => proj.listSessions(s, p?.project_id),
  "sessions.authorize": (s, p) => {
    const { write_config, ...input } = p ?? {};
    const project = proj.getProject(s, need(input, "project_id"));
    if (write_config && !project.root_path) throw invalid("Link a folder to this project first (Projects → Folder)");
    const r = proj.authorizeSession(s, input);
    let config_file: string | null = null;
    if (write_config) {
      try {
        config_file =
          input.agent_id === "codex" ? writeCodexProjectConfig(s, project.root_path!, r.token) : writeClaudeProjectConfig(s, project.root_path!, r.token);
      } catch (e: any) {
        proj.revokeSession(s, r.session.id); // don't leave a usable key nobody can see
        throw invalid(`Could not write the config file: ${e.message}`);
      }
      s.log(USER, project.id, "session.config_written", { type: "session", id: r.session.id }, { file: config_file });
      // The rules file goes with the connection, so any chat in that folder follows the rules.
      try {
        writeRulesFiles(s, project.id);
      } catch {}
    }
    return { ...r, config_file, mcp_config: mcpConfigSnippets(s, r.session.agent_id, r.token) };
  },
  "sessions.revoke": (s, p) => proj.revokeSession(s, need(p, "id")),
  "sessions.permissions": (s, p) => proj.setSessionPermissions(s, need(p, "id"), need(p, "permissions")),
  "sessions.provider_ref": (s, p) => proj.setSessionProviderRef(s, need(p, "id"), p.ref ?? null),

  // memories
  "memories.health": (s, p) => health.memoryHealth(s, need(p, "project_id")),
  "memories.dismiss_pair": (s, p) => health.dismissPair(s, need(p, "project_id"), need(p, "a"), need(p, "b")),
  "memories.merge": (s, p) => health.mergeMemories(s, need(p, "project_id"), need(p, "keep_id"), need(p, "merge_ids"), { appendContent: !!p.append_content }),
  "memories.mark_conflict": (s, p) => health.markConflict(s, need(p, "project_id"), need(p, "a"), need(p, "b")),
  "memories.bulk": (s, p) => health.bulkMemories(s, need(p, "project_id"), { ids: need(p, "ids"), action: need(p, "action"), verification: p.verification }),
  "memories.context_preview": (s, p) => {
    const agent = need(p, "agent") as AgentId;
    if (!(AGENT_IDS as readonly string[]).includes(agent)) throw invalid("Unknown agent");
    return health.contextPreview(s, need(p, "project_id"), agent, (pid) => ({ ...hand.projectContext(s, pid), collaboration: team.collabContext(s, pid) }));
  },
  "memories.list": (s, p) => mem.listMemories(s, need(p, "project_id"), { includeRejected: true, ...p }),
  "memories.search": (s, p) => mem.searchMemoriesSmart(s, need(p, "project_id"), need(p, "query"), { includeRejected: true, ...p }),
  "memories.semantic_status": (s, p) => semanticStatus(s, p.project_id),
  "memories.get": (s, p) => {
    const m = mem.getMemory(s, need(p, "project_id"), need(p, "id"));
    return {
      memory: m,
      related: mem.getRelated(s, m.project_id, m.id),
      revisions: mem.listRevisions(s, m.project_id, m.id),
      similar: mem.findSimilar(s, m.project_id, m),
      backlinks: mem.backlinks(s, m.project_id, m.id).map((x) => ({ id: x.id, title: x.title, relation: x.relation })),
      unlinked: mem.unlinkedMentions(s, m.project_id, m.id),
    };
  },
  "memories.link_mention": (s, p) => mem.linkMention(s, need(p, "project_id"), need(p, "from_id"), need(p, "to_id")),
  "memories.diff": (s, p) => mem.diffRevisions(s, need(p, "project_id"), need(p, "id"), need(p, "from"), need(p, "to")),
  "memories.titles": (s, p) => mem.suggestTitles(s, need(p, "project_id"), String(p.text ?? "")),
  "memories.create": (s, p) => mem.createMemory(s, need(p, "project_id"), need(p, "input")),
  "memories.update": (s, p) => mem.updateMemory(s, need(p, "project_id"), need(p, "id"), need(p, "patch")),
  "memories.flags": (s, p) => mem.setMemoryFlags(s, need(p, "project_id"), need(p, "id"), p.flags ?? {}),
  "memories.delete": (s, p) => (mem.deleteMemory(s, need(p, "project_id"), need(p, "id")), { ok: true }),
  "memories.connect": (s, p) => (mem.connectMemories(s, need(p, "project_id"), need(p, "from_id"), need(p, "to_id"), p.relation ?? "related"), { ok: true }),
  "memories.disconnect": (s, p) => (mem.disconnectMemories(s, need(p, "project_id"), need(p, "from_id"), need(p, "to_id")), { ok: true }),
  "memories.restore": (s, p) => mem.restoreRevision(s, need(p, "project_id"), need(p, "id"), need(p, "revision")),
  "memories.export": (s, p) => ({ content: mem.exportMemories(s, need(p, "project_id"), p.format === "markdown" ? "markdown" : "json") }),
  "memories.import": (s, p) => mem.importMemories(s, need(p, "project_id"), need(p, "content")),
  "memories.templates": () => MEMORY_TEMPLATES,
  "memories.refresh_chat_records": (s, p) => {
    const pid = need(p, "project_id");
    let n = 0;
    for (const c of s.db.all<{ id: string }>("SELECT id FROM conversations WHERE project_id = ?", pid)) if (chats.refreshChatRecord(s, pid, c.id)) n++;
    return { records: n };
  },
  "memories.groups": (s, p) => s.db.all<{ path: string; n: number }>("SELECT path, COUNT(*) AS n FROM memories WHERE project_id = ? AND path <> '' GROUP BY path ORDER BY path", need(p, "project_id")),
  "memories.lock": (s, p) => locked.lockMemory(s, need(p, "project_id"), need(p, "id"), need(p, "password"), USER),
  "memories.read_locked": (s, p) => locked.readLockedMemory(s, need(p, "project_id"), need(p, "id"), need(p, "password"), USER),
  "memories.unlock": (s, p) => locked.unlockMemory(s, need(p, "project_id"), need(p, "id"), need(p, "password"), USER),
  "memories.copy_to_project": (s, p) => mem.copyMemoryToProject(s, need(p, "project_id"), need(p, "id"), need(p, "to_project_id")),

  // tasks
  "tasks.list": (s, p) => tasks.listTasks(s, need(p, "project_id"), p),
  "tasks.get": (s, p) => ({ task: tasks.getTask(s, need(p, "project_id"), need(p, "id")), events: tasks.listTaskEvents(s, p.project_id, p.id) }),
  /** Everything for the task detail panel: the task, its history, discussion, linked memories and test results. */
  "tasks.detail": (s, p) => {
    const projectId = need(p, "project_id");
    const t = tasks.getTask(s, projectId, need(p, "id"));
    const memIds = t.related_memories.slice(0, 50);
    const memories = memIds.length
      ? s.db.all<any>(`SELECT id, title, category, verification FROM memories WHERE project_id = ? AND id IN (${memIds.map(() => "?").join(",")})`, projectId, ...memIds)
      : [];
    // Test results that name this task (or its files) even if nobody linked them.
    const needles = [t.title, ...t.related_files].filter((x) => x && x.length > 3).slice(0, 10);
    const tests = needles.length
      ? s.db.all<any>(
          `SELECT id, title, verification, updated_at FROM memories WHERE project_id = ? AND category = 'testing_result' AND archived = 0 AND (${needles.map(() => "instr(title || ' ' || content, ?) > 0").join(" OR ")}) ORDER BY updated_at DESC LIMIT 10`,
          projectId,
          ...needles,
        )
      : [];
    const messages = s.db.all<any>(
      "SELECT id, sender, (SELECT worker FROM sessions WHERE id = sender_session_id) AS sender_name, recipient, kind, body, created_at FROM messages WHERE project_id = ? AND json_extract(metadata, '$.task_id') = ? ORDER BY created_at, rowid LIMIT 100",
      projectId,
      t.id,
    );
    const deps = t.depends_on.length
      ? s.db.all<any>(`SELECT id, title, status FROM tasks WHERE project_id = ? AND id IN (${t.depends_on.map(() => "?").join(",")})`, projectId, ...t.depends_on)
      : [];
    const usual = t.last_review?.verdict === "approved" || t.last_review?.verdict === "changes_requested" ? t.last_review.by : t.assigned_agent === "claude" ? "codex" : t.assigned_agent === "codex" ? "claude" : null;
    // Waiting for a review while that agent is away: it's yours.
    const reviewer = usual === "user" || (t.status === "under_review" && (usual === "claude" || usual === "codex") && team.userMustReview(s, projectId, usual)) ? "you" : usual;
    return { task: { ...t, related_files: tasks.taskFiles(s, t) }, events: tasks.listTaskEvents(s, projectId, t.id), memories, tests, messages, deps, reviewer };
  },
  "tasks.create": (s, p) => tasks.createTask(s, need(p, "project_id"), need(p, "input")),
  "tasks.update": (s, p) => tasks.updateTask(s, need(p, "project_id"), need(p, "id"), need(p, "patch")),
  "tasks.complete": (s, p) => tasks.completeTask(s, need(p, "project_id"), need(p, "id"), { summary: p.summary, override: !!p.override }),
  "tasks.review": (s, p) => team.userReview(s, need(p, "project_id"), need(p, "id"), { verdict: need(p, "verdict"), notes: p.notes }),
  "tasks.transfer": (s, p) => tasks.transferTask(s, need(p, "project_id"), need(p, "id"), need(p, "to_agent"), p.note ?? "", USER),
  "tasks.delete": (s, p) => (tasks.deleteTask(s, need(p, "project_id"), need(p, "id")), { ok: true }),

  // messages
  "conversations.list": (s, p) => msg.listConversations(s, need(p, "project_id")),
  "conversations.create": (s, p) => msg.createConversation(s, need(p, "project_id"), p),
  "conversations.update": (s, p) => msg.updateConversation(s, need(p, "project_id"), need(p, "id"), p.patch ?? {}),
  "conversations.read": (s, p) => (msg.markConversationRead(s, need(p, "project_id"), need(p, "id"), "user"), { ok: true }),
  "messages.list": (s, p) => msg.listMessages(s, need(p, "project_id"), need(p, "conversation_id")),
  "messages.send": (s, p) => {
    const m = msg.sendMessage(s, need(p, "project_id"), { conversation_id: p.conversation_id, recipient: p.recipient, kind: p.kind, body: p.body, reply_to: p.reply_to, attachments: p.attachments });
    // A clear correction to an agent that's mid-task is feedback for that task's skill journal.
    learn.learnFromChat(s, p.project_id, p.body, p.recipient ?? null);
    return m;
  },
  "messages.thread": (s, p) => msg.getThread(s, need(p, "project_id"), need(p, "id")),
  // A file you attach in the chat: stored as an artifact (no review needed), then referenced by the message.
  "messages.attach": (s, p) =>
    art.shareArtifact(s, need(p, "project_id"), { title: p.title || need(p, "filename"), filename: need(p, "filename"), data_base64: need(p, "data_base64"), attachment: true }),
  "conversations.delete": (s, p) => (msg.deleteConversation(s, need(p, "project_id"), need(p, "id")), { ok: true }),
  "messages.delete": (s, p) => (msg.deleteMessage(s, need(p, "project_id"), need(p, "id")), { ok: true }),

  // handoffs & checkpoints
  "handoffs.list": (s, p) => hand.listHandoffs(s, need(p, "project_id"), p),
  "handoffs.create": (s, p) => hand.createHandoff(s, need(p, "project_id"), p),
  "handoffs.set_status": (s, p) => hand.setHandoffStatus(s, need(p, "project_id"), need(p, "id"), need(p, "status")),
  "handoffs.delete": (s, p) => (hand.deleteHandoff(s, need(p, "project_id"), need(p, "id")), { ok: true }),
  "checkpoints.delete": (s, p) => (hand.deleteCheckpoint(s, need(p, "project_id"), need(p, "id")), { ok: true }),
  "checkpoints.list": (s, p) => hand.listCheckpoints(s, need(p, "project_id"), p.task_id),
  "checkpoints.save": (s, p) => hand.saveCheckpoint(s, need(p, "project_id"), p),
  "context.get": (s, p) => hand.projectContext(s, need(p, "project_id")),

  // usage
  "usage.status": (s) => AGENT_IDS.map((a) => usage.usageStatus(s, a)),
  "usage.history": (s, p) => usage.usageHistory(s, need(p, "agent_id") as AgentId),
  "usage.manual": (s, p) => usage.recordUsage(s, { ...p, source: "manual" }),
  // Codex: free (its app server). Claude: sends one tiny prompt, because it only reports usage with a reply.
  "usage.refresh": async (s, p) => {
    const agent = need(p, "agent") as AgentId;
    const reading = agent === "codex" ? await readCodexUsage() : await readClaudeUsage();
    if (!reading) throw invalid(`Couldn't read ${agent}'s usage (is its command-line tool installed and signed in?)`);
    // Always store a manual refresh, even if unchanged, so "Last usage update" moves.
    return usage.recordUsage(s, { agent_id: agent, source: "adapter", ...reading, note: "refreshed by the user" });
  },

  // locks
  "locks.list": (s, p) => locks.listLocks(s, need(p, "project_id")),
  "locks.release": (s, p) => (locks.releaseLock(s, need(p, "project_id"), need(p, "path"), USER), { ok: true }),

  // notifications & activity
  "notifications.list": (s, p) => s.listNotifications(p ?? {}),
  "notifications.unread": (s) => ({ count: s.unreadNotifications() }),
  "notifications.read": (s, p) => (s.markNotificationsRead(p?.ids ?? "all"), { ok: true }),
  "activity.list": (s, p) => s.listActivity({ projectId: p?.project_id, limit: p?.limit, actor: p?.actor, beforeId: p?.before_id, query: p?.query }),

  // graph
  "graph.get": (s, p) => ({ ...graph.buildGraph(s, need(p, "project_id"), p), layout: graph.getLayout(s, p.project_id) }),
  "graph.save_layout": (s, p) => (graph.saveLayout(s, need(p, "project_id"), need(p, "positions")), { ok: true }),
  "graph.clear_layout": (s, p) => (graph.clearLayout(s, need(p, "project_id")), { ok: true }),
  "graph.hide": (s, p) => {
    graph.hideNode(s, need(p, "project_id"), need(p, "node_id"));
    s.emit({ topic: "memories", project_id: p.project_id }); // triggers a graph refresh
    return { ok: true };
  },
  "graph.unhide_all": (s, p) => {
    graph.unhideAll(s, need(p, "project_id"));
    s.emit({ topic: "memories", project_id: p.project_id });
    return { ok: true };
  },

  // integrations & agents
  "agents.detect": () => integ.detectAdapters(),
  "managed.get": (s, p) => {
    const c = getCoordinator();
    if (!c) throw invalid("Managed mode isn't running");
    return c.state(need(p, "project_id"));
  },
  "managed.update": (s, p) => updateManagedSettings(s, need(p, "project_id"), need(p, "patch")),
  "managed.models": async () => [claudeModelOptions(), await codexModelOptionsNow()],
  "managed.run_now": (s, p) => {
    const c = getCoordinator();
    if (!c) throw invalid("Managed mode isn't running");
    const r = c.wake(need(p, "project_id"), need(p, "agent"), "the user pressed Run now", true);
    if (r.action === "skipped") throw invalid(`Can't run now: ${r.why}`);
    return r;
  },
  "backups.list": (s) => ({ backups: backup.listBackups(s), pending_restore: backup.pendingRestore(s), folder: backup.backupDir(s.dataDir) }),
  "backups.create": (s) => backup.createBackup(s, "manual"),
  "backups.restore": (s, p) => backup.scheduleRestore(s, need(p, "name")),
  "backups.cancel_restore": (s) => backup.cancelRestore(s),
  "backups.delete": (s, p) => backup.deleteBackup(s, need(p, "name")),
  "rules.status": (s, p) => rulesStatus(s, need(p, "project_id")),
  "rules.write": (s, p) => ({ files: writeRulesFiles(s, need(p, "project_id")) }),
  "rules.remove": (s, p) => ({ files: removeRulesFiles(s, need(p, "project_id")) }),
  "team.settings": (s, p) => team.getCollabSettings(s, need(p, "project_id")),
  "team.update_settings": (s, p) => team.updateCollabSettings(s, need(p, "project_id"), need(p, "patch")),
  "team.capabilities": (s, p) => team.getCapabilities(s, need(p, "project_id")),
  "team.detected": (s) => getDetected(s),
  "team.abilities": (s, p) => agentAbilities(s, undefined, p.project_id),
  "bridges.status": (s, p) => ({ bridges: bridges.bridgeStatus(s, p.project_id), assets: p.project_id ? bridges.pendingAssets(s, p.project_id) : [] }),
  "computer.state": (s, p) => computer.computerState(s, p?.project_id),
  "computer.answer": (s, p) => computer.answerComputer(s, need(p, "id"), need(p, "answer")),
  "computer.set": (s, p) => computer.setComputer(s, need(p, "project_id"), { on: p.on, exe: p.exe, choice: p.choice }),
  "computer.stop": (s, p) => computer.stopComputer(s, need(p, "project_id")),
  "bridges.set": (s, p) => bridges.setConfig(s, need(p, "name"), { enabled: p.enabled, command: p.command, args: p.args }),
  "bridges.project": (s, p) => bridges.setProjectBridge(s, need(p, "project_id"), need(p, "name"), !!p.on),
  "bridges.rojo": (s, p) => bridges.setRojo(s, need(p, "project_id"), p.dir || null),
  "bridges.connect": async (s, p) => {
    const l = await bridges.connect(s, need(p, "name"));
    return { tools: l.tools.length };
  },
  "bridges.disconnect": (s, p) => (bridges.disconnect(s, need(p, "name")), { ok: true }),
  "bridges.rojo_start": (s, p) => bridges.startRojo(s, need(p, "project_id")),
  "bridges.rojo_stop": (s) => bridges.stopRojo(s),
  "library.list": (s, p) => lib.listItems(s, { kind: p.kind, skill: p.skill, query: p.query }),
  "library.get": (s, p) => lib.getItem(s, need(p, "id")),
  "library.add": (s, p) => lib.addFromMemory(s, need(p, "project_id"), need(p, "memory_id")),
  "library.delete": (s, p) => (lib.deleteItem(s, need(p, "id")), { ok: true }),
  "library.copy": (s, p) => lib.copyToProject(s, need(p, "project_id"), need(p, "id"), USER),
  "library.access": (s) => lib.listAccess(s),
  "library.set_access": (s, p) => lib.setAccess(s, need(p, "project_id"), need(p, "level")),
  "library.proposals": (s, p) => lib.listProposals(s, p.status ?? "pending"),
  "library.decide": (s, p) => lib.decideProposal(s, need(p, "id"), !!p.approve),
  "library.graph": (s) => lib.libraryGraph(s),
  "library.sync": (s) => lib.syncAllToLibrary(s),
  "queries.list": (s, p) => vault.listQueries(s, need(p, "project_id")),
  "queries.save": (s, p) => vault.saveQuery(s, need(p, "project_id"), { id: p.id, name: need(p, "name"), query: need(p, "query") }),
  "queries.delete": (s, p) => (vault.deleteQuery(s, need(p, "project_id"), need(p, "id")), { ok: true }),
  "queries.run": (s, p) => (p.id ? vault.runSavedQuery(s, need(p, "project_id"), p.id) : vault.runQuery(s, need(p, "project_id"), need(p, "query"))),
  "journal.refresh": (s, p) => ({ id: vault.refreshJournal(s, need(p, "project_id"), p.date ?? vault.localDate()) }),
  "vault_sync.get": (s, p) => vault.getSync(s, need(p, "project_id")),
  "vault_sync.set": (s, p) => vault.setSync(s, need(p, "project_id"), { dir: p.dir ?? "", enabled: !!p.enabled }),
  "vault_sync.run": (s, p) => vault.syncVault(s, need(p, "project_id")),
  "canvas.list": (s, p) => vault.listCanvases(s, need(p, "project_id")),
  "canvas.get": (s, p) => vault.getCanvas(s, need(p, "project_id"), need(p, "id")),
  "canvas.create": (s, p) => vault.createCanvas(s, need(p, "project_id"), { title: need(p, "title"), data: p.data }),
  "canvas.save": (s, p) => vault.saveCanvas(s, need(p, "project_id"), need(p, "id"), { title: p.title, data: p.data }),
  "canvas.delete": (s, p) => (vault.deleteCanvas(s, need(p, "project_id"), need(p, "id")), { ok: true }),
  "learning.summary": (s, p) => learn.learningSummary(s, need(p, "project_id")),
  "learning.journal": (s, p) => learn.journal(s, need(p, "project_id"), need(p, "skill"), 50),
  "learning.overview": (s, p) => learn.overviewFor(s, need(p, "project_id"), need(p, "text")),
  "system.open_in_vscode": (s, p) => openInVsCode(s, need(p, "project_id"), p.path, p.line),
  "preview.status": (s, p) => preview.previewStatus(s, need(p, "project_id")),
  "preview.config": (s, p) => preview.updatePreviewConfig(s, need(p, "project_id"), need(p, "patch")),
  "preview.start": (s, p) => preview.startPreview(s, need(p, "project_id")),
  "preview.open_page": (s, p) => pageServer.openPage(s, need(p, "project_id"), need(p, "path")),
  "preview.pages": (s, p) => ({ pages: pageServer.findPages(s, need(p, "project_id")), target: pageServer.previewTarget(s, p.project_id, ["index.html"]) }),
  "preview.close_page": (s, p) => (pageServer.closePage(s, need(p, "project_id")), { ok: true }),
  "preview.target": (s, p) => {
    const t = tasks.getTask(s, need(p, "project_id"), need(p, "task_id"));
    return pageServer.previewTarget(s, t.project_id, [...t.related_files, ...tasks.reviewFiles(s, t.id)]);
  },
  "preview.stop": (s, p) => preview.stopPreview(s, need(p, "project_id")),
  "playbooks.list": (s, p) => pb.listPlaybooks(s, need(p, "project_id")),
  "playbooks.get": (s, p) => pb.getPlaybook(s, need(p, "project_id"), need(p, "id")),
  "playbooks.save": (s, p) => pb.savePlaybook(s, need(p, "project_id"), need(p, "input")),
  "playbooks.publish": (s, p) => pb.publishPlaybook(s, need(p, "project_id"), need(p, "id")),
  "playbooks.offers": (s) => pb.listPlaybookOffers(s),
  "playbooks.decide": (s, p) => pb.decidePlaybookOffer(s, need(p, "id"), !!p.approve, Number(p.version)),
  "playbooks.delete": (s, p) => pb.deletePlaybook(s, need(p, "project_id"), need(p, "id")),
  "team.refresh_detected": (s) => refreshDetected(s),
  "team.plans": (s, p) => team.listPlans(s, need(p, "project_id")),
  "team.cancel_plan": (s, p) => cancelPlanNow(s, need(p, "project_id"), need(p, "id"), p.notes),
  "team.answer_plan": (s, p) => team.answerPlan(s, need(p, "project_id"), need(p, "id"), { answer: need(p, "answer"), notes: p.notes }),
  "team.decisions": (s, p) => team.listDecisions(s, need(p, "project_id"), { openOnly: !!p.open_only }),
  "team.answer_decision": (s, p) => team.answerDecision(s, need(p, "project_id"), need(p, "id"), { answer: need(p, "answer"), notes: p.notes }),
  "team.cancel_decision": (s, p) => team.cancelDecision(s, need(p, "project_id"), need(p, "id")),
  "team.findings": (s, p) => team.listFindings(s, need(p, "project_id"), need(p, "task_id")),
  "team.scorecards": (s, p) => team.scorecards(s, p.project_id ?? null),
  "team.track_records": (s) => ({ records: team.trackRecords(s), rules: team.SCORE_RULES }),
  "team.task_score": (s, p) => {
    const t = tasks.getTask(s, need(p, "project_id"), need(p, "task_id"));
    return { scorecard: team.scoreTask(s, t), findings: team.listFindings(s, t.project_id, t.id) };
  },
  "managed.resume_loop": (s, p) => (getCoordinator()?.clearLoopPause(need(p, "project_id")), { ok: true }),
  "managed.pause": (s, p) => {
    const c = getCoordinator();
    if (!c) throw invalid("Managed mode isn't running");
    return c.pause(need(p, "project_id"));
  },
  "managed.resume": (s, p) => {
    const c = getCoordinator();
    if (!c) throw invalid("Managed mode isn't running");
    return c.resume(need(p, "project_id"));
  },
  "managed.stop": (s, p) => (getCoordinator()?.stop(need(p, "project_id"), need(p, "agent")), { ok: true }),
  "workers.stop": (s, p) => {
    const w = getCoordinator()?.workers.running(need(p, "project_id")).find((x) => x.id === need(p, "id"));
    if (w) void getCoordinator()!.workers.stop({ id: w.id });
    return { ok: !!w };
  },
  "agents.cli_job": () => integ.getCliJob(),
  "agents.cli_install": (s, p) => integ.startCliJob(s, need(p, "agent"), "install"),
  "agents.cli_uninstall": (s, p) => integ.startCliJob(s, need(p, "agent"), "uninstall"),
  "agents.updates": () => updates.cliUpdates(),
  "agents.check_updates": (s) => updates.checkCliUpdates(s),
  "agents.cli_update": (s, p) => {
    const agent = need(p, "agent") as AgentId;
    const busy = getCoordinator()?.runningProjects(agent) ?? [];
    if (busy.length) throw invalid(`${agent === "claude" ? "Claude" : "Codex"} is working right now (${busy.join(", ")}). Update it when it's done, or stop its run first.`);
    return integ.startCliJob(s, agent, "update");
  },
  "agents.tools": () => toolList(),
  "sessions.clear": (s, p) => proj.clearSessionActivity(s, need(p, "id")),
  "agents.monitor": (s, p) => {
    const rows = proj.listSessions(s, p?.project_id).filter((x) => x.status === "authorized");
    const coord = getCoordinator();
    const at = (r: (typeof rows)[number]) => {
      if (r.worker) {
        const w = coord?.state(r.project_id).workers.find((x) => x.session_id === r.id);
        const { task_id, ...now } = agentNow(s, r, { running: !!w });
        return { ...now, worker_id: w?.id ?? null, current_task: w ? s.db.get<any>("SELECT id, title, status FROM tasks WHERE id = ?", w.task_id) ?? null : null };
      }
      const run = r.managed ? coord?.state(r.project_id).agents[r.agent_id] : undefined;
      const { task_id, ...now } = agentNow(s, r, { running: !!run?.running, queued: !!run?.queued });
      return { ...now, current_task: task_id ? s.db.get<any>("SELECT id, title, status FROM tasks WHERE id = ?", task_id) ?? null : null };
    };
    return rows.map((r) => ({
      ...at(r),
      // Quiet for a week, or never used: folded away (an agent Brimtail runs in the open project stays).
      old: !(r.managed && p?.project_id) && (r.last_activity_at ? Date.now() - Date.parse(r.last_activity_at) > 7 * 86_400_000 : Date.now() - Date.parse(r.authorized_at) > 86_400_000),
      session: r,
      project_name: s.db.get<any>("SELECT name FROM projects WHERE id = ?", r.project_id)?.name,
      // Completion clears ownership and may be recorded by the reviewer. Use the last claim.
      last_completed: s.db.get<any>(
        `SELECT t.id, t.title, t.completed_at AS created_at FROM tasks t
         JOIN (SELECT target_id, session_id, MAX(id) FROM activity_logs
               WHERE project_id = ? AND action = 'task.claim' GROUP BY target_id) c ON c.target_id = t.id
         WHERE t.project_id = ? AND t.assigned_agent = ? AND c.session_id = ?
           AND t.status = 'completed' AND t.kind <> 'review' ORDER BY t.completed_at DESC LIMIT 1`,
        r.project_id, r.project_id, r.agent_id, r.id,
      ) ?? null,
      pending_messages: r.worker ? 0 : msg.unreadCount(s, r.project_id, r.agent_id),
      blockers: proj.currentBlockers(s, r),
      // Managed pause and run-end saves have no session id. Their state names the agents covered.
      last_checkpoint: s.db.get<any>(
        `SELECT id, summary, created_at FROM checkpoints WHERE project_id = ? AND
         (session_id = ? OR (? AND session_id IS NULL AND agent = 'system'
          AND json_type(state, ?) = 'object')) ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        r.project_id, r.id, r.managed && !r.worker ? 1 : 0, "$." + r.agent_id,
      ) ?? null,
      handoff: s.db.get<any>("SELECT id, status, to_agent, from_agent FROM handoffs WHERE project_id = ? AND (from_agent = ? OR to_agent = ?) ORDER BY created_at DESC LIMIT 1", r.project_id, r.agent_id, r.agent_id) ?? null,
      locks: s.db.all<any>("SELECT path FROM file_locks WHERE session_id = ?", r.id).map((x) => x.path),
      usage: usage.usageStatus(s, r.agent_id),
    }));
  },

  // workspace
  "files.list": (s, p) => ws.listDir(s, need(p, "project_id"), p.path ?? ""),
  "files.read": (s, p) => ws.readFile(s, need(p, "project_id"), need(p, "path")),
  "terminal.run": (s, p) => ws.terminalRun(s, need(p, "project_id"), need(p, "command")),
  "terminal.running": (_s, p) => ws.terminalRunning(need(p, "project_id")),
  "terminal.kill": (_s, p) => (ws.terminalKill(need(p, "id")), { ok: true }),

  // shared artifacts
  "artifacts.list": (s, p) => art.listArtifacts(s, need(p, "project_id"), { task_id: p.task_id, kind: p.kind, includeArchived: !!p.include_archived }),
  "artifacts.get": (s, p) => art.getArtifact(s, need(p, "project_id"), need(p, "id")),
  "artifacts.content": (s, p) => art.artifactContent(s, need(p, "project_id"), need(p, "id"), p.version, { dataUrl: true }),
  "artifacts.compare": (s, p) => art.compareVersions(s, need(p, "project_id"), need(p, "id"), Number(need(p, "from")), Number(need(p, "to"))),
  "artifacts.share": (s, p) => art.shareArtifact(s, need(p, "project_id"), p),
  "artifacts.review": (s, p) => art.reviewArtifact(s, need(p, "project_id"), need(p, "id"), { verdict: need(p, "verdict"), comment: p.comment, version: p.version }),
  "artifacts.archive": (s, p) => art.archiveArtifact(s, need(p, "project_id"), need(p, "id")),
  "artifacts.delete": (s, p) => art.deleteArtifact(s, need(p, "project_id"), need(p, "id")),

  // Time Machine
  "snapshots.list": (s, p) => ({ snapshots: snap.listSnapshots(s, need(p, "project_id")), settings: snap.getTmSettings(s, p.project_id) }),
  "snapshots.detail": (s, p) => snap.snapshotDetail(s, need(p, "project_id"), need(p, "id")),
  "snapshots.create": (s, p) => snap.createSnapshot(s, need(p, "project_id"), { label: p.label, kind: "manual" }),
  "snapshots.compare": (s, p) => snap.compareSnapshots(s, need(p, "project_id"), need(p, "from"), p.to ?? "current"),
  "snapshots.delete_preview": (s, p) => snap.deletePreview(s, need(p, "project_id"), need(p, "id")),
  "snapshots.file_diff": (s, p) => snap.snapshotFileDiff(s, need(p, "project_id"), need(p, "from"), need(p, "path"), p.to ?? "current"),
  "snapshots.restore": (s, p) => snap.restoreSnapshot(s, need(p, "project_id"), need(p, "id"), { files: p.files, tasks: !!p.tasks, memories: !!p.memories, remove_new: !!p.remove_new }),
  "snapshots.export": (s, p) => snap.exportSnapshot(s, need(p, "project_id"), need(p, "id"), need(p, "folder")),
  "snapshots.delete": (s, p) => snap.deleteSnapshot(s, need(p, "project_id"), need(p, "id")),
  "snapshots.settings": (s, p) => snap.updateTmSettings(s, need(p, "project_id"), need(p, "patch")),

  // Live Workspace
  "workspace.live": (s, p) => snap.liveChanges(s, need(p, "project_id"), p.limit ?? 40),

  // Project Health
  "health.get": (s, p) => ({ ...phealth.projectHealth(s, need(p, "project_id")), running: phealth.isRunning(p.project_id) }),
  "health.runs": (s, p) => phealth.listHealthRuns(s, need(p, "project_id"), p.kind, p.limit ?? 20),
  "health.config": (s, p) => phealth.updateHealthConfig(s, need(p, "project_id"), need(p, "patch")),
  // Long-running: started here, the result arrives as a "health" event (the UI refreshes then).
  "health.run": (s, p) => {
    const kind = need(p, "kind");
    if (kind !== "tests" && kind !== "audit") throw invalid("kind must be tests or audit");
    const pending = phealth.runHealthCheck(s, need(p, "project_id"), kind);
    pending.catch((e) => console.error("[core] health check failed:", e?.message ?? e));
    // Quick failures (no folder, no test command, already running) come back as errors; a long run returns "started".
    return Promise.race([pending.then((run) => ({ started: true, done: true, run })), new Promise((r) => setTimeout(() => r({ started: true, done: false }), 1500))]);
  },

  // Analytics
  "analytics.get": (s, p) => {
    const out = analytics(s, p.project_id ?? null, p.days ?? 30);
    if (!p.project_id) return { ...out, context: null };
    const c = health.contextPreview(s, p.project_id, "claude", (pid) => ({ ...hand.projectContext(s, pid), collaboration: team.collabContext(s, pid) }));
    return { ...out, context: { approx_tokens: c.approx_tokens, size_chars: c.size_chars, hidden: c.hidden.length } };
  },

  // Scheduled jobs
  "jobs.list": (s, p) => jobs.listJobs(s, need(p, "project_id")),
  "jobs.create": (s, p) => jobs.createJob(s, need(p, "project_id"), need(p, "job")),
  "jobs.update": (s, p) => jobs.updateJob(s, need(p, "project_id"), need(p, "id"), need(p, "patch")),
  "jobs.delete": (s, p) => jobs.deleteJob(s, need(p, "project_id"), need(p, "id")),
  "jobs.run": (s, p) => jobs.runJob(s, need(p, "project_id"), need(p, "id"), { manual: true }),

  // System tray: one line about the agents across all projects.
  "tray.status": (s) => {
    const coord = getCoordinator();
    const projects = proj.listProjects(s, false);
    const runningAgents = new Set<string>();
    for (const pr of projects) {
      const st = coord?.state(pr.id);
      for (const ag of AGENT_IDS) if (st?.agents[ag]?.running) runningAgents.add(ag);
    }
    const decisions = s.db.get<any>("SELECT COUNT(*) n FROM decisions WHERE status = 'open'")?.n ?? 0;
    const limited = AGENT_IDS.filter((a) => usage.usageStatus(s, a).level === "limit_reached");
    const parts = [
      runningAgents.size ? `Running: ${[...runningAgents].join(", ")}` : "No agent running",
      limited.length ? `Out of usage: ${limited.join(", ")}` : "",
      decisions ? `${decisions} decision${decisions === 1 ? "" : "s"} waiting` : "",
    ].filter(Boolean);
    return { text: parts.join(" · "), halted: s.isHalted(), running: [...runningAgents], decisions };
  },
};
