// Vault phase 3: chat records in the vault, chats and attachments in the graph, the local graph.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConversation, sendMessage } from "../src/domains/messages.js";
import * as mem from "../src/domains/memories.js";
import { chatRecordText, refreshActiveChatRecords, refreshChatRecord } from "../src/domains/chatRecords.js";
import { buildGraph } from "../src/domains/graph.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

function chatWithWork() {
  const seed = seedTwoProjects(env.s);
  const chat = createConversation(env.s, seed.A.id, { title: "Sword game" });
  sendMessage(env.s, seed.A.id, { conversation_id: chat.id, body: "Make a sword with a fire slash." });
  const task = call(env.s, seed.aCodex, "task_create", { title: "Fire slash VFX", assigned_agent: "codex", acceptance_criteria: ["looks hot"] });
  call(env.s, seed.aCodex, "agent_send_message", { recipient: "claude", body: "Starting the slash", task_id: task.id });
  const lesson = call(env.s, seed.aCodex, "memory_create", { title: "Keep slash particles small", content: "Big ones look cheap.", category: "lesson" }).memory;
  call(env.s, seed.aCodex, "agent_send_message", { recipient: "user", kind: "completion", body: "Fire slash done." });
  return { seed, chat, task, lesson };
}

describe("chat records", () => {
  it("say what you asked, the tasks, the results, and link the memories made in the chat", () => {
    const { seed, chat, lesson } = chatWithWork();
    const rec = chatRecordText(env.s, seed.A.id, chat.id)!;
    expect(rec.title).toBe("Chat: Sword game");
    expect(rec.content).toMatch(/## What you asked[\s\S]*Make a sword with a fire slash\./);
    expect(rec.content).toMatch(/## Tasks[\s\S]*Fire slash VFX: (assigned|planned) \(codex\)/);
    expect(rec.content).toMatch(/## Results the agents reported[\s\S]*codex: Fire slash done\./);
    expect(rec.content).toMatch(/\[\[Keep slash particles small\]\]/);
    const id = refreshChatRecord(env.s, seed.A.id, chat.id)!;
    const m = mem.getMemory(env.s, seed.A.id, id);
    expect(m).toMatchObject({ path: "Chats", conversation_id: chat.id, verification: "confirmed", review_status: "approved" });
    // Its [[links]] connect it to the memories made in the chat.
    expect(mem.backlinks(env.s, seed.A.id, lesson.id).map((x) => x.id)).toContain(id);
    // Nothing changed: no new revision.
    refreshChatRecord(env.s, seed.A.id, chat.id);
    expect(mem.getMemory(env.s, seed.A.id, id).revision).toBe(1);
    // New activity: refreshed.
    sendMessage(env.s, seed.A.id, { conversation_id: chat.id, body: "Now add an ice slash too." });
    expect(refreshActiveChatRecords(env.s, seed.A.id)).toBe(1);
    expect(mem.getMemory(env.s, seed.A.id, id).content).toMatch(/ice slash too/);
  });

  it("a chat you never wrote in gets no record", () => {
    const seed = seedTwoProjects(env.s);
    const chat = createConversation(env.s, seed.A.id, { title: "Agents only" });
    expect(chatRecordText(env.s, seed.A.id, chat.id)).toBeNull();
  });
});

describe("graph", () => {
  it("shows chats linked to their memories, messages and tasks, and attachments on memories", () => {
    const { seed, chat, task, lesson } = chatWithWork();
    const art = call(env.s, seed.aCodex, "artifact_share", { title: "Slash shot", kind: "screenshot", content: "img", filename: "s.txt" });
    call(env.s, seed.aCodex, "memory_update", { memory_id: lesson.id, attachments: [art.id] });
    const g = buildGraph(env.s, seed.A.id);
    const has = (a: string, b: string, label: string) => g.edges.some((e) => e.source === a && e.target === b && e.label === label);
    expect(g.nodes.find((n) => n.id === `conversation:${chat.id}`)).toMatchObject({ type: "conversation", label: "Sword game" });
    expect(has(`conversation:${chat.id}`, `memory:${lesson.id}`, "made in chat")).toBe(true);
    expect(has(`conversation:${chat.id}`, `task:${task.id}`, "worked on")).toBe(true);
    expect(has(`memory:${lesson.id}`, `attachment:${art.id}`, "attached")).toBe(true);
    expect(g.nodes.find((n) => n.id === `memory:${lesson.id}`)!.type).toBe("lesson");
  });

  it("local graph: only what's within the chosen number of links of one node", () => {
    const { seed, chat, lesson } = chatWithWork();
    const one = buildGraph(env.s, seed.A.id, { focus: `memory:${lesson.id}`, depth: 1 });
    const ids = new Set(one.nodes.map((n) => n.id));
    expect(ids.has(`memory:${lesson.id}`)).toBe(true);
    expect(ids.has(`conversation:${chat.id}`)).toBe(true); // one link away
    expect(ids.has(`project:${seed.A.id}`)).toBe(false); // two links away
    const two = buildGraph(env.s, seed.A.id, { focus: `memory:${lesson.id}`, depth: 2 });
    expect(two.nodes.length).toBeGreaterThan(one.nodes.length);
    expect(one.edges.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
  });
});
