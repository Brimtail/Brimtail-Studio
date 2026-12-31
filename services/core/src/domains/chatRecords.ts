// Chat records: every chat you've written in gets a memory in the vault (group "Chats") that says
// what you asked, what you decided, which plans and tasks came out of it (with their status), the
// results the agents reported, and [[links]] to every memory made in it. Built from the real
// records, so it costs no AI usage, and kept up to date as the chat goes on.
import { json } from "../db.js";
import { SYSTEM, type Studio } from "../studio.js";
import { createMemory, updateMemory } from "./memories.js";

const clip = (t: string, n: number) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const day = (iso: string) => iso.slice(0, 10);

/** The record's text for one chat, or null when you haven't written in it. */
export function chatRecordText(s: Studio, projectId: string, conversationId: string): { title: string; content: string } | null {
  const conv = s.db.get<any>("SELECT id, title FROM conversations WHERE id = ? AND project_id = ?", conversationId, projectId);
  if (!conv) return null;
  const asked = s.db.all<any>(
    "SELECT body, kind, created_at FROM messages WHERE conversation_id = ? AND sender = 'user' AND kind <> 'decision' ORDER BY created_at",
    conversationId,
  );
  if (!asked.length) return null;
  const decided = s.db.all<any>("SELECT body, created_at FROM messages WHERE conversation_id = ? AND sender = 'user' AND kind = 'decision' ORDER BY created_at", conversationId);
  const planIds = [
    ...new Set(
      s.db
        .all<any>("SELECT metadata FROM messages WHERE conversation_id = ? AND json_extract(metadata, '$.plan_id') IS NOT NULL", conversationId)
        .map((m) => json<any>(m.metadata, {}).plan_id as string),
    ),
  ];
  const plans = planIds.map((id) => s.db.get<any>("SELECT title, status FROM plans WHERE id = ? AND project_id = ?", id, projectId)).filter(Boolean);
  const taskIds = [
    ...new Set(
      s.db
        .all<any>("SELECT metadata FROM messages WHERE conversation_id = ? AND json_extract(metadata, '$.task_id') IS NOT NULL", conversationId)
        .map((m) => json<any>(m.metadata, {}).task_id as string),
    ),
  ];
  const tasks = taskIds.map((id) => s.db.get<any>("SELECT title, status, assigned_agent, kind FROM tasks WHERE id = ? AND project_id = ?", id, projectId)).filter(Boolean);
  const results = s.db.all<any>("SELECT sender, body, created_at FROM messages WHERE conversation_id = ? AND kind = 'completion' ORDER BY created_at", conversationId);
  const mems = s.db.all<any>(
    "SELECT title FROM memories WHERE conversation_id = ? AND project_id = ? AND review_status <> 'rejected' AND archived = 0 AND json_extract(properties, '$.chat_record') IS NULL ORDER BY created_at",
    conversationId,
    projectId,
  );

  const lines: string[] = [`Record of the chat "${conv.title}", kept up to date by Brimtail.`, ""];
  lines.push("## What you asked");
  for (const m of asked.slice(-25)) lines.push(`- ${day(m.created_at)}: ${clip(m.body, 400)}`);
  if (decided.length) {
    lines.push("", "## What you decided");
    for (const m of decided.slice(-20)) lines.push(`- ${day(m.created_at)}: ${clip(m.body.replace(/^The user decided /, ""), 300)}`);
  }
  if (plans.length) {
    lines.push("", "## Plans");
    for (const p of plans) lines.push(`- ${clip(p.title, 150)} (${String(p.status).replace(/_/g, " ")})`);
  }
  if (tasks.length) {
    lines.push("", "## Tasks");
    for (const t of tasks.slice(0, 60)) lines.push(`- ${clip(t.title, 150)}: ${String(t.status).replace(/_/g, " ")}${t.assigned_agent ? ` (${t.assigned_agent})` : ""}${t.kind === "review" ? " [review]" : ""}`);
  }
  if (results.length) {
    lines.push("", "## Results the agents reported");
    for (const r of results.slice(-10)) lines.push(`- ${day(r.created_at)} ${r.sender}: ${clip(r.body, 500)}`);
  }
  if (mems.length) {
    lines.push("", "## Memories made in this chat");
    for (const m of mems.slice(0, 80)) lines.push(`- [[${m.title.replace(/[[\]|]/g, " ").trim()}]]`);
  }
  return { title: `Chat: ${clip(conv.title, 120)}`, content: lines.join("\n").slice(0, 20_000) };
}

/** Creates or refreshes one chat's record (only when something changed, so history stays meaningful). */
export function refreshChatRecord(s: Studio, projectId: string, conversationId: string): string | null {
  const rec = chatRecordText(s, projectId, conversationId);
  if (!rec) return null;
  const cur = s.db.get<any>(
    "SELECT id, title, content FROM memories WHERE project_id = ? AND json_extract(properties, '$.chat_record') = ?",
    projectId,
    conversationId,
  );
  if (!cur) {
    const { memory } = createMemory(
      s,
      projectId,
      {
        title: rec.title,
        content: rec.content,
        category: "agent_communication",
        verification: "confirmed",
        path: "Chats",
        properties: { chat_record: conversationId },
        conversation_id: conversationId,
      },
      SYSTEM,
    );
    return memory.id;
  }
  if (cur.title !== rec.title || cur.content !== rec.content) updateMemory(s, projectId, cur.id, { title: rec.title, content: rec.content }, SYSTEM);
  return cur.id;
}

/** Refreshes the records of chats that had activity since their record was last written. */
export function refreshActiveChatRecords(s: Studio, projectId: string): number {
  const convs = s.db.all<{ id: string }>(
    `SELECT c.id FROM conversations c WHERE c.project_id = ?
       AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.sender = 'user')
       AND (SELECT MAX(created_at) FROM messages m WHERE m.conversation_id = c.id) >
           COALESCE((SELECT updated_at FROM memories x WHERE x.project_id = c.project_id AND json_extract(x.properties, '$.chat_record') = c.id), '')`,
    projectId,
  );
  for (const c of convs)
    try {
      refreshChatRecord(s, projectId, c.id);
    } catch (e) {
      console.error("[core] chat record failed:", e);
    }
  return convs.length;
}

/** Keeps chat records current: a few seconds after chat activity in a project. */
export function startChatRecords(s: Studio, delayMs = 8000) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const onEvent = (ev: { topic: string; project_id: string | null }) => {
    if (!ev.project_id || (ev.topic !== "messages" && ev.topic !== "tasks")) return;
    const pid = ev.project_id;
    if (timers.has(pid)) return;
    timers.set(
      pid,
      setTimeout(() => {
        timers.delete(pid);
        refreshActiveChatRecords(s, pid);
      }, delayMs),
    );
  };
  s.events.on("event", onEvent);
  return () => {
    s.events.off("event", onEvent);
    for (const t of timers.values()) clearTimeout(t);
  };
}
