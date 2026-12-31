// Vault phase 1: the chat a memory came from, attachments, properties, nested groups, templates and
// locked notes (encrypted; agents never see the text).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConversation, sendMessage } from "../src/domains/messages.js";
import * as mem from "../src/domains/memories.js";
import * as locked from "../src/domains/lockedNotes.js";
import { USER } from "../src/studio.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("vault foundations", () => {
  it("an agent's memory remembers the chat you were working in", () => {
    const seed = seedTwoProjects(env.s);
    const chat = createConversation(env.s, seed.A.id, { title: "Game ideas" });
    sendMessage(env.s, seed.A.id, { conversation_id: chat.id, body: "plan the shop" });
    const m = call(env.s, seed.aCodex, "memory_create", { title: "Shop is server-side", content: "All purchases are checked on the server.", category: "architecture_decision" }).memory;
    expect(m.conversation_id).toBe(chat.id);
    expect(mem.listMemories(env.s, seed.A.id, { conversation_id: chat.id }).map((x) => x.id)).toEqual([m.id]);
  });

  it("templates fill the layout, category and default properties", () => {
    const seed = seedTwoProjects(env.s);
    const m = call(env.s, seed.aClaude, "memory_create", { title: "Sword clips through walls", template: "bug", properties: { severity: "blocking" } }).memory;
    expect(m.category).toBe("known_bug");
    expect(m.content).toMatch(/## Steps to reproduce/);
    expect(m.properties).toEqual({ severity: "blocking", status: "open" }); // yours win over the template's
    expectCode(() => call(env.s, seed.aClaude, "memory_create", { title: "x", template: "nope" }), "invalid");
  });

  it("nested groups list a group and everything inside it", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "memory_search", { query: "x" });
    const mk = (title: string, path: string) => call(env.s, seed.aClaude, "memory_create", { title, content: "c", category: "documentation", path }).memory;
    const sword = mk("Sword of light", " Game / Weapons/ Sword ");
    const bow = mk("Bow of night", "Game/Weapons");
    mk("Shop for swords", "Game/Shop");
    mk("Some other thing", "Gamey"); // a different group that only starts with the same letters
    expect(sword.path).toBe("Game/Weapons/Sword");
    expect(mem.listMemories(env.s, seed.A.id, { path: "Game/Weapons" }).map((x) => x.title).sort()).toEqual(["Bow of night", "Sword of light"]);
    expect(mem.listMemories(env.s, seed.A.id, { path: "Game" }).length).toBe(3);
    expect(bow.path).toBe("Game/Weapons");
    expectCode(() => mk("deep", "a/b/c/d/e/f/g/h/i"), "invalid");
  });

  it("properties and attachments are checked, and kept when other fields change", () => {
    const seed = seedTwoProjects(env.s);
    const art = call(env.s, seed.aCodex, "artifact_share", { title: "Ref", kind: "screenshot", content: "img", filename: "r.txt" });
    const m = call(env.s, seed.aCodex, "memory_create", { title: "VFX ref", content: "c", category: "documentation", properties: { skill: "vfx" }, attachments: [art.id] }).memory;
    expect(m).toMatchObject({ properties: { skill: "vfx" }, attachments: [art.id] });
    const u = call(env.s, seed.aCodex, "memory_update", { memory_id: m.id, title: "VFX reference" });
    expect(u).toMatchObject({ properties: { skill: "vfx" }, attachments: [art.id] });
    expectCode(() => call(env.s, seed.aCodex, "memory_create", { title: "x", content: "c", category: "documentation", attachments: ["art_nope"] }), "not_found");
    expectCode(() => call(env.s, seed.aCodex, "memory_update", { memory_id: m.id, properties: { "bad/name": "x" } }), "invalid");
    // Another project's artifact can't be attached.
    const other = call(env.s, seed.bClaude, "artifact_share", { title: "B", kind: "screenshot", content: "img", filename: "b.txt" });
    expectCode(() => call(env.s, seed.aCodex, "memory_update", { memory_id: m.id, attachments: [other.id] }), "not_found");
  });

  it("locked notes: encrypted, hidden from agents and search, history scrubbed, opened only with the password", () => {
    const seed = seedTwoProjects(env.s);
    const { memory } = mem.createMemory(env.s, seed.A.id, { title: "Test logins", content: "admin / hunter22-test", category: "documentation" });
    mem.updateMemory(env.s, seed.A.id, memory.id, { content: "admin / hunter22-test (updated)" });
    locked.lockMemory(env.s, seed.A.id, memory.id, "pass1234", USER);
    const raw = env.s.db.get<any>("SELECT content FROM memories WHERE id = ?", memory.id).content;
    expect(raw).not.toMatch(/hunter22/); // encrypted at rest
    expect(env.s.db.get<any>("SELECT COUNT(*) n FROM memory_revisions WHERE memory_id = ? AND content LIKE '%hunter22%'", memory.id).n).toBe(0);
    // Agents see that it exists, never the text.
    expect(call(env.s, seed.aCodex, "memory_get", { memory_id: memory.id })).toMatchObject({ locked: true, content: locked.LOCKED_PLACEHOLDER });
    const hits = call(env.s, seed.aCodex, "memory_search", { query: "Test logins" }) as any[];
    expect(hits[0].snippet).toBe(locked.LOCKED_PLACEHOLDER);
    // Only you, only with the password.
    expectCode(() => locked.readLockedMemory(env.s, seed.A.id, memory.id, "pass1234", { actor: "codex", sessionId: null }), "forbidden");
    expectCode(() => locked.readLockedMemory(env.s, seed.A.id, memory.id, "wrong-pass", USER), "invalid");
    expect(locked.readLockedMemory(env.s, seed.A.id, memory.id, "pass1234", USER).content).toBe("admin / hunter22-test (updated)");
    // Its text can't be changed while locked; the title can.
    expectCode(() => call(env.s, seed.aCodex, "memory_update", { memory_id: memory.id, content: "overwrite" }), "invalid");
    call(env.s, seed.aCodex, "memory_update", { memory_id: memory.id, title: "Test logins (staging)" });
    expect(locked.readLockedMemory(env.s, seed.A.id, memory.id, "pass1234", USER).content).toBe("admin / hunter22-test (updated)");
    locked.unlockMemory(env.s, seed.A.id, memory.id, "pass1234", USER);
    expect(mem.getMemory(env.s, seed.A.id, memory.id)).toMatchObject({ locked: false, content: "admin / hunter22-test (updated)", title: "Test logins (staging)" });
  });
});
