// The knowledge graph is DERIVED from real rows every time. Nothing is decorative.
import type { GraphData, GraphEdge, GraphNode, GraphNodeType } from "@brimtail/shared-types";
import { NODE_COLORS } from "@brimtail/shared-types";
import { json } from "../db.js";
import type { Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { invalid } from "../errors.js";

const MEMORY_TYPE: Record<string, GraphNodeType> = {
  architecture_decision: "decision",
  known_bug: "bug",
  bug_fix: "solution",
  documentation: "documentation",
  testing_result: "test",
  lesson: "lesson",
  example: "example",
};

const taskColor = (status: string) =>
  status === "completed" ? NODE_COLORS.completed : status === "failed" ? NODE_COLORS.bug : NODE_COLORS.pending;

function memoryColor(type: GraphNodeType) {
  switch (type) {
    case "decision":
      return NODE_COLORS.decision;
    case "bug":
      return NODE_COLORS.bug;
    case "solution":
      return NODE_COLORS.completed;
    case "documentation":
      return NODE_COLORS.file;
    case "lesson":
      return NODE_COLORS.lesson;
    case "example":
      return NODE_COLORS.example;
    default:
      return NODE_COLORS.shared_memory;
  }
}

const short = (t: string, n = 48) => (t.length > n ? t.slice(0, n - 1) + "…" : t);

export function buildGraph(s: Studio, projectId: string, opts: { includeMessages?: boolean; focus?: string; depth?: number } = {}): GraphData {
  const p = getProject(s, projectId);
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const addNode = (n: GraphNode) => nodes.set(n.id, n);
  const addEdge = (source: string, target: string, label: string) => {
    if (nodes.has(source) && nodes.has(target) && source !== target) edges.push({ id: `${source}->${target}:${label}`, source, target, label });
  };

  const projNode = `project:${p.id}`;
  addNode({ id: projNode, type: "project", label: p.name, color: NODE_COLORS.project, agent: null, session_id: null, created_at: p.created_at, ref: { kind: "project", id: p.id }, meta: {} });

  const sessions = s.db.all<any>("SELECT id, agent_id, label, status, authorized_at FROM sessions WHERE project_id = ?", projectId);
  const agentsUsed = new Set<string>();
  for (const ses of sessions) agentsUsed.add(ses.agent_id);
  const tasks = s.db.all<any>("SELECT * FROM tasks WHERE project_id = ?", projectId);
  for (const t of tasks) if (t.assigned_agent) agentsUsed.add(t.assigned_agent);

  // Agents busy right now light up on the graph.
  const working = new Set(s.db.all<any>("SELECT DISTINCT agent a FROM managed_runs WHERE project_id = ? AND status = 'running' UNION SELECT agent_id FROM sessions WHERE project_id = ? AND managed = 0 AND status = 'authorized' AND last_activity_at > ? AND activity_status IN ('planning','working','testing','reviewing')", projectId, projectId, new Date(Date.now() - 15 * 60_000).toISOString()).map((r) => r.a));
  for (const a of agentsUsed) {
    addNode({ id: `agent:${a}`, type: "agent", label: a === "codex" ? "Codex" : "Claude", color: a === "codex" ? NODE_COLORS.codex : NODE_COLORS.claude, agent: a as any, session_id: null, created_at: null, ref: { kind: "agent", id: a }, meta: { working: working.has(a) } });
  }
  for (const ses of sessions) {
    const id = `session:${ses.id}`;
    addNode({ id, type: "session", label: ses.label || `${ses.agent_id} session`, color: ses.agent_id === "codex" ? NODE_COLORS.codex : NODE_COLORS.claude, agent: ses.agent_id, session_id: ses.id, created_at: ses.authorized_at, ref: { kind: "session", id: ses.id }, meta: { status: ses.status } });
    addEdge(`agent:${ses.agent_id}`, id, "session");
    addEdge(projNode, id, "authorized");
  }

  // Chats: one node each (those with messages), linked to what came out of them.
  for (const c of s.db.all<any>(
    "SELECT c.id, c.title, c.created_at, c.status FROM conversations c WHERE c.project_id = ? AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)",
    projectId,
  )) {
    addNode({ id: `conversation:${c.id}`, type: "conversation", label: short(c.title), color: NODE_COLORS.conversation, agent: null, session_id: null, created_at: c.created_at, ref: { kind: "conversation", id: c.id }, meta: { status: c.status } });
    addEdge(projNode, `conversation:${c.id}`, "chat");
  }

  const mems = s.db.all<any>("SELECT id, title, category, source_agent, source_session_id, verification, pinned, created_at, conversation_id, attachments FROM memories WHERE project_id = ? AND archived = 0", projectId);
  for (const m of mems) {
    const type = MEMORY_TYPE[m.category] ?? "memory";
    const id = `memory:${m.id}`;
    addNode({ id, type, label: short(m.title), color: memoryColor(type), agent: m.source_agent, session_id: m.source_session_id, created_at: m.created_at, ref: { kind: "memory", id: m.id }, meta: { category: m.category, verification: m.verification, pinned: !!m.pinned } });
    if (m.source_session_id && nodes.has(`session:${m.source_session_id}`)) addEdge(`session:${m.source_session_id}`, id, "recorded");
    else if (!m.conversation_id || !nodes.has(`conversation:${m.conversation_id}`)) addEdge(projNode, id, "memory");
    if (m.conversation_id) addEdge(`conversation:${m.conversation_id}`, id, "made in chat");
    // Files and images attached to it.
    for (const aid of json<string[]>(m.attachments, [])) {
      const nid = `attachment:${aid}`;
      if (!nodes.has(nid)) {
        const art = s.db.get<any>("SELECT title, kind, created_at FROM artifacts WHERE id = ? AND project_id = ?", aid, projectId);
        if (!art) continue;
        addNode({ id: nid, type: "attachment", label: short(art.title, 32), color: NODE_COLORS.file, agent: null, session_id: null, created_at: art.created_at, ref: { kind: "artifact", id: aid }, meta: { kind: art.kind } });
      }
      addEdge(id, nid, "attached");
    }
  }
  for (const r of s.db.all<any>("SELECT from_id, to_id, relation FROM memory_relations WHERE project_id = ?", projectId))
    addEdge(`memory:${r.from_id}`, `memory:${r.to_id}`, r.relation);

  const files = new Set<string>();
  for (const t of tasks) {
    const id = `task:${t.id}`;
    addNode({ id, type: "task", label: short(t.title), color: taskColor(t.status), agent: t.assigned_agent, session_id: t.owner_session_id, created_at: t.created_at, ref: { kind: "task", id: t.id }, meta: { status: t.status, priority: t.priority } });
    addEdge(projNode, id, "task");
  }
  for (const t of tasks) {
    const id = `task:${t.id}`;
    if (t.assigned_agent) addEdge(`agent:${t.assigned_agent}`, id, "assigned");
    for (const mid of json<string[]>(t.related_memories, [])) addEdge(id, `memory:${mid}`, "references");
    for (const f of json<string[]>(t.related_files, [])) {
      const fid = `file:${f.toLowerCase()}`;
      if (!files.has(fid)) {
        files.add(fid);
        addNode({ id: fid, type: "file", label: f.split(/[\\/]/).pop() ?? f, color: NODE_COLORS.file, agent: null, session_id: null, created_at: null, ref: { kind: "file", id: f }, meta: { path: f } });
      }
      addEdge(id, fid, "modifies");
    }
  }
  for (const d of s.db.all<any>("SELECT d.task_id, d.depends_on_id FROM task_dependencies d JOIN tasks t ON t.id = d.task_id WHERE t.project_id = ?", projectId))
    addEdge(`task:${d.task_id}`, `task:${d.depends_on_id}`, "depends on");

  for (const l of s.db.all<any>("SELECT path, display_path, agent FROM file_locks WHERE project_id = ?", projectId)) {
    const fid = `file:${l.path}`;
    const shown: string = l.display_path ?? l.path;
    if (!nodes.has(fid)) addNode({ id: fid, type: "file", label: shown.split("/").pop()!, color: NODE_COLORS.file, agent: null, session_id: null, created_at: null, ref: { kind: "file", id: shown }, meta: { path: shown } });
    addEdge(`agent:${l.agent}`, fid, "locked");
  }

  for (const h of s.db.all<any>("SELECT id, task_id, from_agent, to_agent, status, reason, created_at FROM handoffs WHERE project_id = ?", projectId)) {
    const id = `handoff:${h.id}`;
    addNode({ id, type: "handoff", label: `Handoff ${h.from_agent}→${h.to_agent}`, color: h.status === "accepted" ? NODE_COLORS.completed : NODE_COLORS.pending, agent: h.from_agent, session_id: null, created_at: h.created_at, ref: { kind: "handoff", id: h.id }, meta: { status: h.status } });
    addEdge(`agent:${h.from_agent}`, id, "handed off");
    addEdge(id, `agent:${h.to_agent}`, "to");
    if (h.task_id) addEdge(id, `task:${h.task_id}`, "for task");
  }
  for (const c of s.db.all<any>("SELECT id, task_id, agent, summary, created_at FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC LIMIT 100", projectId)) {
    const id = `checkpoint:${c.id}`;
    addNode({ id, type: "checkpoint", label: short(c.summary, 32), color: NODE_COLORS.file, agent: c.agent, session_id: null, created_at: c.created_at, ref: { kind: "checkpoint", id: c.id }, meta: {} });
    if (c.task_id) addEdge(id, `task:${c.task_id}`, "checkpoint");
    else addEdge(projNode, id, "checkpoint");
  }

  if (opts.includeMessages !== false) {
    for (const m of s.db.all<any>("SELECT id, conversation_id, sender, sender_session_id, kind, body, metadata, created_at FROM messages WHERE project_id = ? ORDER BY created_at DESC LIMIT 200", projectId)) {
      const id = `message:${m.id}`;
      const agent = m.sender === "codex" || m.sender === "claude" ? m.sender : null;
      addNode({ id, type: "message", label: short(`${m.kind.replace(/_/g, " ")}: ${m.body}`, 36), color: agent === "codex" ? NODE_COLORS.codex : agent === "claude" ? NODE_COLORS.claude : NODE_COLORS.file, agent: m.sender, session_id: m.sender_session_id, created_at: m.created_at, ref: { kind: "message", id: m.id }, meta: { kind: m.kind } });
      if (agent) addEdge(`agent:${agent}`, id, "sent");
      else if (!nodes.has(`conversation:${m.conversation_id}`)) addEdge(projNode, id, m.sender === "user" ? "you sent" : "studio sent"); // no more floating dots
      addEdge(`conversation:${m.conversation_id}`, id, "in chat");
      const md = json<any>(m.metadata, {});
      if (md.task_id) addEdge(id, `task:${md.task_id}`, "about");
      if (md.handoff_id) addEdge(id, `handoff:${md.handoff_id}`, "about");
    }
  }

  // Drop what the user hid (and any links touching it).
  const hidden = new Set(s.db.all<{ node_id: string }>("SELECT node_id FROM graph_hidden WHERE project_id = ?", projectId).map((r) => r.node_id));
  if (hidden.size) {
    for (const h of hidden) if (h !== projNode) nodes.delete(h);
  }
  // Chats link to the tasks they talked about (from all their messages, not just the shown ones).
  for (const r of s.db.all<any>(
    "SELECT DISTINCT conversation_id AS c, json_extract(metadata, '$.task_id') AS t FROM messages WHERE project_id = ? AND json_extract(metadata, '$.task_id') IS NOT NULL",
    projectId,
  ))
    addEdge(`conversation:${r.c}`, `task:${r.t}`, "worked on");

  // Local graph: only what's within `depth` links of one node.
  if (opts.focus && nodes.has(opts.focus)) {
    const depth = Math.max(1, Math.min(4, Math.floor(Number(opts.depth) || 1)));
    const live = edges.filter((e) => nodes.has(e.source) && nodes.has(e.target));
    const keep = new Set([opts.focus]);
    let frontier = [opts.focus];
    for (let d = 0; d < depth; d++) {
      const next: string[] = [];
      for (const e of live)
        for (const [a, b] of [[e.source, e.target], [e.target, e.source]])
          if (frontier.includes(a) && !keep.has(b)) {
            keep.add(b);
            next.push(b);
          }
      frontier = next;
    }
    for (const id of [...nodes.keys()]) if (!keep.has(id)) nodes.delete(id);
  }
  return {
    project_id: projectId,
    nodes: [...nodes.values()],
    edges: edges.filter((e) => nodes.has(e.source) && nodes.has(e.target)),
    hidden_count: hidden.size,
  } as GraphData & { hidden_count: number };
}

export function hideNode(s: Studio, projectId: string, nodeId: string) {
  getProject(s, projectId);
  if (nodeId.startsWith("project:")) throw invalid("The project node can't be hidden");
  s.db.run("INSERT OR IGNORE INTO graph_hidden (project_id, node_id, hidden_at) VALUES (?,?,?)", projectId, String(nodeId).slice(0, 300), new Date().toISOString());
  s.log({ actor: "user", sessionId: null }, projectId, "graph.hide", { type: "node", id: nodeId });
}

export function unhideAll(s: Studio, projectId: string) {
  s.db.run("DELETE FROM graph_hidden WHERE project_id = ?", projectId);
  s.log({ actor: "user", sessionId: null }, projectId, "graph.unhide_all", null);
}

export function getLayout(s: Studio, projectId: string) {
  return s.db.all<{ node_id: string; x: number; y: number }>("SELECT node_id, x, y FROM graph_layout WHERE project_id = ?", projectId);
}

export function saveLayout(s: Studio, projectId: string, positions: { node_id: string; x: number; y: number }[]) {
  getProject(s, projectId);
  s.db.tx(() => {
    for (const p of positions.slice(0, 5000)) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      s.db.run(
        "INSERT INTO graph_layout (project_id, node_id, x, y) VALUES (?,?,?,?) ON CONFLICT(project_id, node_id) DO UPDATE SET x=excluded.x, y=excluded.y",
        projectId,
        String(p.node_id),
        p.x,
        p.y,
      );
    }
  });
}

export function clearLayout(s: Studio, projectId: string) {
  s.db.run("DELETE FROM graph_layout WHERE project_id = ?", projectId);
}
