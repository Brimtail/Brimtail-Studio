import type { Actor, Conversation, Message, MessageKind } from "@brimtail/shared-types";
import { AGENT_IDS, MESSAGE_KINDS } from "@brimtail/shared-types";
import { json, newId, now } from "../db.js";
import { forbidden, invalid, limitReached, notFound } from "../errors.js";
import { findSecret } from "../secrets.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { nameOf, workerName } from "./workers.js";

const isAgent = (a: Actor) => a === "codex" || a === "claude";

export function listConversations(s: Studio, projectId: string): Conversation[] {
  return s.db.all<Conversation>("SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC", projectId);
}

export function getConversation(s: Studio, projectId: string, id: string): Conversation {
  const c = s.db.get<Conversation>("SELECT * FROM conversations WHERE id = ? AND project_id = ?", id, projectId);
  if (!c) throw notFound("Conversation");
  return c;
}

export function createConversation(
  s: Studio,
  projectId: string,
  input: { title: string; kind?: Conversation["kind"]; max_turns?: number },
  a: Actx = USER,
): Conversation {
  getProject(s, projectId);
  if (!input.title?.trim()) throw invalid("Conversation title is required");
  const max = input.max_turns ?? s.getSettings().default_max_turns;
  if (!Number.isInteger(max) || max < 1 || max > 500) throw invalid("max_turns must be 1-500");
  const id = newId("cnv");
  const t = now();
  s.db.run(
    "INSERT INTO conversations (id, project_id, title, kind, max_turns, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
    id,
    projectId,
    input.title.trim(),
    input.kind ?? "group",
    max,
    t,
    t,
  );
  s.log(a, projectId, "conversation.create", { type: "conversation", id }, { title: input.title });
  s.emit({ topic: "messages", project_id: projectId });
  return getConversation(s, projectId, id);
}

/** User-only: raise the cap or reopen a conversation that hit its turn limit. */
export function updateConversation(
  s: Studio,
  projectId: string,
  id: string,
  patch: { max_turns?: number; status?: Conversation["status"]; reset_turns?: boolean },
  a: Actx = USER,
): Conversation {
  const c = getConversation(s, projectId, id);
  const max = patch.max_turns ?? c.max_turns;
  const turns = patch.reset_turns ? 0 : c.turn_count;
  let status = patch.status ?? c.status;
  if (status === "limit_reached" && turns < max) status = "open";
  s.db.run("UPDATE conversations SET max_turns=?, turn_count=?, status=?, updated_at=? WHERE id=?", max, turns, status, now(), id);
  s.log(a, projectId, "conversation.update", { type: "conversation", id }, patch);
  s.emit({ topic: "messages", project_id: projectId });
  return getConversation(s, projectId, id);
}

function defaultConversation(s: Studio, projectId: string): Conversation {
  const c = s.db.get<Conversation>(
    "SELECT * FROM conversations WHERE project_id = ? AND kind = 'group' AND title = 'General' ORDER BY created_at LIMIT 1",
    projectId,
  );
  return c ?? createConversation(s, projectId, { title: "General", kind: "group" }, { actor: "system", sessionId: null });
}

/**
 * The conversation an agent is currently working in.
 * 1. Where the USER last wrote to it (or to everyone). That's the thread the user chose, and
 *    one misplaced agent message can't drag it elsewhere. Writing in another conversation moves it.
 * 2. If the user never wrote to it: where it last sent or received a non-system message.
 * Automatic "system" notices never count.
 */
export function activeConversation(s: Studio, projectId: string, agent: Actor): Conversation | null {
  const fromUser = s.db.get<Conversation>(
    `SELECT c.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.project_id = ? AND m.sender = 'user' AND (m.recipient = ? OR m.recipient IS NULL) AND c.status <> 'closed'
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
    projectId,
    agent,
  );
  if (fromUser) return fromUser;
  return (
    s.db.get<Conversation>(
      `SELECT c.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.project_id = ? AND m.sender <> 'system' AND c.status <> 'closed'
          AND (m.sender = ? OR m.recipient = ? OR m.recipient IS NULL)
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
      projectId,
      agent,
      agent,
    ) ?? null
  );
}

/**
 * THE rule for where agents and Brimtail post: the chat the user last wrote in (to anyone). Old chats
 * are off-limits until the user writes in one again, which makes it the current chat. Null only
 * before the user has written anywhere in this project.
 */
export function currentConversation(s: Studio, projectId: string): Conversation | null {
  return (
    s.db.get<Conversation>(
      `SELECT c.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.project_id = ? AND m.sender = 'user' AND c.status <> 'closed'
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
      projectId,
    ) ?? null
  );
}

function rowToMessage(s: Studio, r: any): Message {
  const name = workerName(s, r.sender_session_id);
  return {
    ...r,
    reply_to: r.reply_to ?? null,
    ...(name ? { sender_name: name } : {}),
    metadata: json(r.metadata, {}),
    read_by: s.db.all<{ reader: Actor }>("SELECT reader FROM message_reads WHERE message_id = ?", r.id).map((x) => x.reader),
  };
}

export function sendMessage(
  s: Studio,
  projectId: string,
  input: {
    conversation_id?: string;
    recipient?: Actor | null;
    kind?: MessageKind;
    body: string;
    metadata?: Record<string, unknown>;
    /** For system notices: put the notice in this agent's current conversation. */
    thread_of?: Actor;
    /** Reply in the thread of this message (same project; the reply goes to its conversation). */
    reply_to?: string | null;
    /** Artifact ids (art_…) attached to the message. */
    attachments?: string[];
    /** Tells about something an agent's tool already saved (a verdict, a plan): the chat's turn limit doesn't refuse it. */
    saved?: boolean;
  },
  a: Actx = USER,
): Message {
  getProject(s, projectId);
  const body = input.body?.trim();
  if (!body) throw invalid("Message body is required");
  if (body.length > 20_000) throw invalid("Message is too long (max 20,000 characters)");
  const kind = input.kind ?? "message";
  if (!MESSAGE_KINDS.includes(kind)) throw invalid("Unknown message kind");
  if (input.recipient && !(AGENT_IDS as readonly string[]).includes(input.recipient) && input.recipient !== "user")
    throw invalid("Recipient must be codex, claude or user");
  if (input.recipient === a.actor) throw invalid("Cannot message yourself");
  const secret = findSecret(s, body);
  if (secret) throw invalid(`Rejected: message looks like it contains a ${secret}`);

  // Agents and Brimtail are locked to the chat the user last wrote in. Anything aimed elsewhere (an old
  // chat, or a thread in one) goes to the current chat instead. Only the user posts anywhere.
  const lockedTo = a.actor !== "user" ? currentConversation(s, projectId) : null;
  if (lockedTo) {
    const target = input.reply_to
      ? s.db.get<{ c: string }>("SELECT conversation_id AS c FROM messages WHERE id = ? AND project_id = ?", input.reply_to, projectId)?.c
      : input.conversation_id;
    if (target && target !== lockedTo.id) input = { ...input, reply_to: undefined, conversation_id: undefined };
  }
  // An agent answering a message the user sent to it alone (To: that agent, or @mentioning only it)
  // replies in that message's thread, so the main chat stays clean. Only in the current chat.
  if (isAgent(a.actor) && lockedTo && !input.reply_to && !input.conversation_id && (input.recipient === "user" || !input.recipient)) {
    const asked = s.db.get<{ id: string; created_at: string; conversation_id: string }>(
      `SELECT m.id, m.created_at, m.conversation_id FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.project_id = ? AND m.conversation_id = ? AND m.sender = 'user' AND m.reply_to IS NULL AND c.status <> 'closed'
         AND (m.recipient = ? OR (m.recipient IS NULL AND json_extract(m.metadata, '$.mentions') = json_array(?)))
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`,
      projectId,
      lockedTo!.id,
      a.actor,
      a.actor,
    );
    // Only the newest thing the user asked this agent counts, in ANY conversation: once the user has
    // written to it (or to everyone) since, that older message isn't what it's answering.
    const newer =
      asked &&
      s.db.get(
        "SELECT 1 FROM messages WHERE project_id = ? AND sender = 'user' AND (recipient = ? OR recipient IS NULL) AND (created_at > ? OR (created_at = ? AND id <> ?))",
        projectId,
        a.actor,
        asked.created_at,
        asked.created_at,
        asked.id,
      );
    const answered = asked && s.db.get("SELECT 1 FROM messages WHERE reply_to = ? AND sender = ?", asked.id, a.actor);
    if (asked && !newer && !answered) input = { ...input, reply_to: asked.id };
  }
  // What an agent tells the user must be seen: a final summary always goes in the main chat, and so does
  // a reply in a thread the user never wrote in (one between the agents, or under a Brimtail notice).
  if (isAgent(a.actor) && input.reply_to && input.recipient === "user") {
    const p = s.db.get<any>("SELECT id, conversation_id, reply_to FROM messages WHERE id = ? AND project_id = ?", input.reply_to, projectId);
    const root = p && (p.reply_to ?? p.id);
    const usersThread = p && s.db.get("SELECT 1 FROM messages WHERE project_id = ? AND sender = 'user' AND (id = ? OR reply_to = ?)", projectId, root, root);
    if (p && (kind === "completion" || !usersThread)) input = { ...input, reply_to: undefined, conversation_id: p.conversation_id };
  }
  // Threads: a reply goes into the parent's conversation and points at the thread's first message.
  let replyTo: string | null = null;
  let parentConv: string | null = null;
  if (input.reply_to) {
    const parent = s.db.get<any>("SELECT id, conversation_id, reply_to FROM messages WHERE id = ? AND project_id = ?", input.reply_to, projectId);
    if (!parent) throw notFound("The message you're replying to");
    replyTo = parent.reply_to ?? parent.id;
    parentConv = parent.conversation_id;
    if (input.conversation_id && input.conversation_id !== parentConv) throw invalid("reply_to is in a different conversation");
  }
  const attachments = [...new Set(input.attachments ?? [])];
  if (attachments.length > 10) throw invalid("At most 10 attachments per message");
  for (const aid of attachments)
    if (!s.db.get("SELECT 1 FROM artifacts WHERE id = ? AND project_id = ?", aid, projectId)) throw notFound(`Attachment ${aid}`);
  const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
  if (attachments.length) metadata.attachments = attachments;
  const mentions = [...new Set([...body.matchAll(/(^|[^\w@])@(codex|claude|user)\b/gi)].map((m) => m[2].toLowerCase()))];
  if (mentions.length) metadata.mentions = mentions;

  // System notices use thread_of to find the relevant agent's active chat.
  // Where it goes: the chat the user named or replied in (the user only); otherwise the current chat.
  // Before the user has written anywhere: where the agent has been talking, then General.
  const threadAgent = isAgent(a.actor) ? a.actor : input.thread_of;
  const conv = (parentConv ?? input.conversation_id)
    ? getConversation(s, projectId, (parentConv ?? input.conversation_id)!)
    : lockedTo ?? (threadAgent ? activeConversation(s, projectId, threadAgent) : null) ?? defaultConversation(s, projectId);
  if (conv.status === "closed") throw invalid("Conversation is closed");

  const id = newId("msg");
  s.db.tx(() => {
    if (isAgent(a.actor)) {
      // Conversation limit guards subscription usage against endless agent back-and-forth.
      if (!input.saved && (conv.status === "limit_reached" || conv.turn_count >= conv.max_turns)) {
        s.db.run("UPDATE conversations SET status='limit_reached', updated_at=? WHERE id=?", now(), conv.id);
        throw limitReached(
          `Conversation "${conv.title}" reached its limit of ${conv.max_turns} agent turns. Ask the user to extend it.`,
        );
      }
      s.db.run("UPDATE conversations SET turn_count = turn_count + 1, updated_at=? WHERE id=?", now(), conv.id);
    } else {
      s.db.run("UPDATE conversations SET updated_at=? WHERE id=?", now(), conv.id);
    }
    s.db.run(
      "INSERT INTO messages (id, project_id, conversation_id, sender, sender_session_id, recipient, kind, body, metadata, created_at, reply_to) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id,
      projectId,
      conv.id,
      a.actor,
      a.sessionId,
      input.recipient ?? null,
      kind,
      body,
      JSON.stringify(metadata),
      now(),
      replyTo,
    );
  });
  const after = getConversation(s, projectId, conv.id);
  if (isAgent(a.actor) && conv.status !== "limit_reached" && after.turn_count >= after.max_turns) {
    s.db.run("UPDATE conversations SET status='limit_reached' WHERE id=?", conv.id);
    s.notify(projectId, "approval_required", `Conversation limit reached: ${conv.title}`, "Agents stopped messaging. Extend the limit to continue.", "warning");
  }
  if (kind === "blocker") s.notify(projectId, "agent_error", `${nameOf(s, a.sessionId, a.actor)} reported a blocker`, body.slice(0, 200), "warning");
  s.log(a, projectId, "message.send", { type: "message", id }, { kind, recipient: input.recipient ?? null, conversation: conv.id });
  s.emit({ topic: "messages", project_id: projectId });
  const stored = rowToMessage(s, s.db.get("SELECT * FROM messages WHERE id = ?", id));
  s.messageStored(stored);
  return stored;
}

export function listMessages(s: Studio, projectId: string, conversationId: string, limit = 500): Message[] {
  getConversation(s, projectId, conversationId);
  return s.db
    .all<any>(
      `SELECT x.*, (SELECT COUNT(*) FROM messages r WHERE r.reply_to = x.id) AS reply_count
         FROM (SELECT * FROM messages WHERE project_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT ?) x ORDER BY x.created_at`,
      projectId,
      conversationId,
      limit,
    )
    .map((r) => rowToMessage(s, r));
}

/** A thread: its first message and every reply, oldest first. */
export function getThread(s: Studio, projectId: string, rootId: string): Message[] {
  const root = s.db.get<any>("SELECT * FROM messages WHERE id = ? AND project_id = ?", rootId, projectId);
  if (!root) throw notFound("Message");
  const first = root.reply_to ? s.db.get<any>("SELECT * FROM messages WHERE id = ? AND project_id = ?", root.reply_to, projectId) ?? root : root;
  const replies = s.db.all<any>("SELECT * FROM messages WHERE project_id = ? AND reply_to = ? ORDER BY created_at, rowid", projectId, first.id);
  return [first, ...replies].map((r) => rowToMessage(s, r));
}

export function inbox(s: Studio, projectId: string, reader: Actor, opts: { unreadOnly?: boolean; markRead?: boolean; limit?: number } = {}): Message[] {
  const rows = s.db.all<any>(
    `SELECT * FROM messages m
      WHERE m.project_id = ? AND m.sender <> ? AND (m.recipient = ? OR m.recipient IS NULL)
        ${opts.unreadOnly ? "AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.reader = ?)" : ""}
      ORDER BY m.created_at ${opts.unreadOnly ? "ASC, m.rowid ASC" : "DESC, m.rowid DESC"} LIMIT ?`,
    projectId,
    reader,
    reader,
    ...(opts.unreadOnly ? [reader] : []),
    opts.limit ?? 100,
  );
  // Unread ones are worked through from the oldest; rereading wants the newest. Both read oldest first.
  if (!opts.unreadOnly) rows.reverse();
  if (opts.markRead) {
    const t = now();
    for (const r of rows) s.db.run("INSERT OR IGNORE INTO message_reads (message_id, reader, read_at) VALUES (?,?,?)", r.id, reader, t);
    if (rows.length) s.emit({ topic: "messages", project_id: projectId });
  }
  return rows.map((r) => rowToMessage(s, r));
}

export function unreadCount(s: Studio, projectId: string, reader: Actor): number {
  return (
    s.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM messages m WHERE m.project_id = ? AND m.sender <> ? AND (m.recipient = ? OR m.recipient IS NULL)
         AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.reader = ?)`,
      projectId,
      reader,
      reader,
      reader,
    )?.n ?? 0
  );
}

/** User-only: permanently deletes a conversation and all its messages. */
export function deleteConversation(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete conversations");
  const c = getConversation(s, projectId, id);
  s.db.run("DELETE FROM conversations WHERE id = ? AND project_id = ?", id, projectId);
  s.log(a, projectId, "conversation.delete", { type: "conversation", id }, { title: c.title });
  s.emit({ topic: "messages", project_id: projectId });
}

/** User-only: permanently deletes one message. */
export function deleteMessage(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user can delete messages");
  const m = s.db.get<any>("SELECT id, sender FROM messages WHERE id = ? AND project_id = ?", id, projectId);
  if (!m) throw notFound("Message");
  s.db.run("DELETE FROM messages WHERE id = ? AND project_id = ?", id, projectId);
  s.log(a, projectId, "message.delete", { type: "message", id }, { sender: m.sender });
  s.emit({ topic: "messages", project_id: projectId });
}

export function markConversationRead(s: Studio, projectId: string, conversationId: string, reader: Actor) {
  getConversation(s, projectId, conversationId);
  const t = now();
  s.db.run(
    "INSERT OR IGNORE INTO message_reads (message_id, reader, read_at) SELECT id, ?, ? FROM messages WHERE project_id = ? AND conversation_id = ? AND sender <> ?",
    reader,
    t,
    projectId,
    conversationId,
    reader,
  );
  s.emit({ topic: "messages", project_id: projectId });
}
