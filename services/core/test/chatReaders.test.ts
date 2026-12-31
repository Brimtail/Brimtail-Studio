import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEFT_OUT, listChats, readChat, type ChatEvent, type ChatRoots } from "../src/chatImport/readers.js";

let dir: string;
let roots: ChatRoots;
const codexThread = "11111111-2222-3333-4444-555555555555";
const key = `sk-${"a".repeat(30)}`;

const write = (file: string, rows: unknown[], cut = "") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n" + cut);
};
const claudeFile = (name = "a") => path.join(dir, ".claude", "projects", "C--work-game", `${name}.jsonl`);
const codexFile = () => path.join(dir, ".codex", "sessions", "2026", "12", "01", `rollout-x-${codexThread}.jsonl`);

const c = (type: "user" | "assistant", uuid: string, parentUuid: string | null, content: unknown, more = {}) => ({
  type, uuid, parentUuid, cwd: "C:\\work\\game", timestamp: "2026-12-01T10:00:00Z", message: { role: type, content }, ...more,
});
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } };
const claudeRows = [
  c("user", "u1", null, [{ type: "text", text: `Make a sword. password: hunter2222` }, image]),
  c("assistant", "a1", "u1", [{ type: "thinking", thinking: "hmm" }]),
  c("assistant", "a2", "a1", [{ type: "text", text: "Done." }, { type: "tool_use", name: "Write", input: { file_path: "src/sword.ts" } }]),
  { type: "attachment", uuid: "x1", parentUuid: "a2" },
  c("user", "u2", "x1", "Make it red"),
  c("assistant", "a3", "u2", [{ type: "text", text: "Red it is." }]),
  c("user", "u3", "a2", [{ type: "text", text: "Make it blue" }, image]),
  c("user", "m1", "u3", "meta words", { isMeta: true }),
  c("assistant", "s1", "u3", [{ type: "text", text: "helper words" }], { isSidechain: true }),
  { type: "some-new-type", anything: 1 },
  { type: "system", subtype: "compact_boundary", uuid: "b1", parentUuid: null },
  c("user", "k1", "b1", "Summary so far", { isCompactSummary: true }),
  { type: "custom-title", customTitle: "Sword game" },
];

const item = (payload: unknown) => ({ timestamp: "2026-12-01T10:00:00Z", type: "response_item", payload });
const say = (role: string, text: string) => item({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
const codexRows = [
  { type: "session_meta", payload: { id: codexThread, cwd: "C:\\work\\shop" } },
  say("developer", "rules"),
  say("user", "<environment_context>x</environment_context>"),
  say("user", "Build a shop"),
  item({ type: "reasoning" }),
  item({ type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Add File: shop.lua\n+x\n*** End Patch" }),
  say("assistant", `Built. Key ${key}`),
  say("user", "Add a pet"),
  say("assistant", "Pet added."),
  { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
  say("user", "Add a hat"),
  { type: "future_thing" },
];

const all = async (id: string, opts: { fromByte?: number; endByte?: number } = {}) => {
  const out: ChatEvent[] = [];
  for await (const e of readChat(id, { roots, ...opts })) out.push(e);
  return out;
};
const said = (events: ChatEvent[]) => events.filter((e) => e.kind === "user" || e.kind === "agent").map((e) => e.text);
const idOf = async (source: string) => (await listChats(roots)).find((x) => x.source === source)!.id;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "chats-"));
  roots = { claude: path.join(dir, ".claude"), codex: path.join(dir, ".codex") };
  write(claudeFile(), claudeRows, '{"type":"user","uuid":"cut');
  write(codexFile(), codexRows, '{"type":"resp');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("chat readers", () => {
  it("reads a Claude chat: rewound, internal and cut lines left out, secrets and repeats handled", async () => {
    const events = await all(await idOf("claude"));
    expect(said(events)).toEqual([`Make a sword. ${LEFT_OUT}`, "Done.", "Make it blue"]);
    expect(events.filter((e) => e.kind === "image")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "file").map((e) => e.path)).toEqual(["src/sword.ts"]);
    expect(events.filter((e) => e.kind === "summary").map((e) => e.text)).toEqual(["Summary so far"]);
    const why = events.filter((e) => e.kind === "skipped").map((e) => e.text);
    for (const reason of ["thinking", "rewound", "duplicate_image", "meta", "sidechain", "internal", "unreadable"]) expect(why).toContain(reason);
    expect(events.reduce((n, e) => n + (e.redacted ?? 0), 0)).toBe(1);
  });

  it("reads a Codex chat", async () => {
    const events = await all(await idOf("codex"));
    expect(said(events)).toEqual(["Build a shop", `Built. Key ${LEFT_OUT}`, "Add a hat"]);
    expect(events.filter((e) => e.kind === "file").map((e) => e.path)).toEqual(["shop.lua"]);
    expect(events.some((e) => e.text === "unreadable")).toBe(true);
    expect(JSON.stringify(events)).not.toContain(key);
  });

  it("continues from a byte and stops at the size seen earlier", async () => {
    const id = await idOf("claude");
    const whole = await all(id);
    const endByte = fs.statSync(claudeFile()).size;
    fs.appendFileSync(claudeFile(), "\n" + JSON.stringify(c("user", "u9", "k1", "added later")) + "\n");
    expect(await all(id, { endByte })).toEqual(whole);
    const from = whole.find((e) => e.text === "Make it blue")!.offset;
    expect(await all(id, { fromByte: from, endByte })).toEqual(whole.filter((e) => e.offset >= from));
  });

  it("names chats from the title, the Codex index or the first words", async () => {
    let list = await listChats(roots);
    expect(list.map((x) => [x.source, x.name, x.folder]).sort()).toEqual([
      ["claude", "Sword game", "C:\\work\\game"],
      ["codex", "Build a shop", "C:\\work\\shop"],
    ]);
    write(path.join(dir, ".codex", "session_index.jsonl"), [{ id: codexThread, thread_name: "Shop chat" }]);
    write(claudeFile(), claudeRows.slice(0, 3));
    list = await listChats(roots);
    expect(list.map((x) => x.name).sort()).toEqual([`Make a sword. ${LEFT_OUT}`, "Shop chat"]);
  });

  it("lists by reading only the two ends, and reads only the picked chat", async () => {
    const filler = c("assistant", "f", "u1", [{ type: "text", text: "x".repeat(1000) }]);
    write(claudeFile("big"), [claudeRows[0], ...Array(600).fill(filler), { type: "custom-title", customTitle: "Big one" }]);
    const streams = vi.spyOn(fs, "createReadStream");
    const realOpen = fs.promises.open;
    let bytes = 0;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const read = handle.read.bind(handle) as any;
      (handle as any).read = async (...a: any[]) => {
        const r = await read(...a);
        if (String(args[0]).endsWith("big.jsonl")) bytes += r.bytesRead;
        return r;
      };
      return handle;
    });
    const big = (await listChats(roots)).find((x) => x.name === "Big one")!;
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(192 * 1024);
    // The only file read as a stream is Codex's name index.
    expect(streams.mock.calls.filter((x) => !String(x[0]).endsWith("session_index.jsonl"))).toEqual([]);
    streams.mockClear();
    await all(big.id);
    expect(new Set(streams.mock.calls.map((x) => String(x[0])))).toEqual(new Set([claudeFile("big")]));
  });

  it("parses the two sample chats", async () => {
    const sample = (name: string) => path.join(__dirname, "fixtures", "chats", name);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [from, to] of [["claude.jsonl", claudeFile()], ["codex.jsonl", codexFile()], ["codex-session_index.jsonl", path.join(dir, ".codex", "session_index.jsonl")]]) {
      fs.mkdirSync(path.dirname(to!), { recursive: true });
      fs.copyFileSync(sample(from!), to!);
    }
    const claude = await all(await idOf("claude"));
    expect(said(claude)).toEqual([
      "I want a small app that counts coffee beans. It must work offline.",
      "I'll make it one HTML file, so it works offline.",
      "The button is too small, see the picture.",
      `No wait, make it count tea leaves too. My ${LEFT_OUT}`,
      "Done: it counts beans and tea leaves. Not tested on a phone.",
    ]);
    expect(claude.filter((e) => e.kind === "image")).toHaveLength(1);
    expect(claude.filter((e) => e.text === "duplicate_image")).toHaveLength(1);
    expect(claude.filter((e) => e.kind === "file").map((e) => path.win32.basename(e.path!))).toEqual(["index.html"]);
    const codex = await all(await idOf("codex"));
    expect(said(codex)).toEqual(["Make the bean counter's button bigger.", "The button is bigger now. 3 tests pass."]);
    expect(codex.filter((e) => e.kind === "file").map((e) => path.win32.basename(e.path!))).toEqual(["index.html"]);
    expect((await listChats(roots)).map((x) => x.name).sort()).toEqual(["Bean Counter", "Bean Counter button"]);
  });

  it("reads a Codex chat that only has completed messages, and takes back its turns", async () => {
    const done = (type: string, text: string) => ({ type: "event_msg", payload: { type: "item_completed", item: { type, content: [{ type: "text", text }] } } });
    write(codexFile(), [codexRows[0], done("UserMessage", "One"), done("AgentMessage", "Did one"), done("UserMessage", "Two"), { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } }, done("UserMessage", "Three")]);
    expect(said(await all(await idOf("codex")))).toEqual(["One", "Did one", "Three"]);
    expect((await listChats(roots)).find((x) => x.source === "codex")!.name).toBe("One");
  });

  it("takes back one turn when a message is on both kinds of line", async () => {
    const both = (text: string) => [say("user", text), { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text }] } } }];
    write(codexFile(), [codexRows[0], ...both("yes"), ...both("yes"), ...both("no"), { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 2 } }]);
    expect(said(await all(await idOf("codex")))).toEqual(["yes"]);
  });

  it("only leaves out real copies in a chat that mixes both kinds of line", async () => {
    const done = (type: string, text: string) => ({ type: "event_msg", payload: { type: "item_completed", item: { type, content: [{ type: "text", text }] } } });
    const back = { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } };
    const read = async (rows: unknown[]) => {
      write(codexFile(), [codexRows[0], ...rows]);
      return said(await all(await idOf("codex")));
    };
    expect(await read([say("user", "First"), say("assistant", "Old answer"), say("user", "Second"), done("UserMessage", "Second"), say("assistant", "New answer"), done("AgentMessage", "New answer")])).toEqual(["First", "Old answer", "Second", "New answer"]);
    // A taken-back completed message must not hide the same words said again.
    expect(await read([done("UserMessage", "Again"), done("AgentMessage", "Ok"), back, say("user", "Again"), say("assistant", "Ok")])).toEqual(["Again", "Ok"]);
    // The response line can have an extra block the completed one lacks; it is still one turn.
    const extra = item({ type: "message", role: "user", content: [{ type: "input_text", text: "<image>" }, { type: "input_text", text: "Look" }] });
    expect(await read([say("user", "Keep"), extra, done("UserMessage", "Look"), back])).toEqual(["Keep"]);
  });

  it.skipIf(!(zlib as any).zstdCompressSync)("lists a compressed chat with a huge first line from its start only", async () => {
    const pack = (rows: unknown[]) => fs.writeFileSync(`${codexFile()}.zst`, (zlib as any).zstdCompressSync(Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n"))));
    const listed = async () => (await listChats(roots)).find((x) => x.source === "codex");
    const folder = codexRows[0]!.payload!;
    fs.rmSync(codexFile());
    pack([codexRows[0], say("user", "Build a shop"), say("assistant", "x".repeat(4_000_000))]);
    expect(await listed()).toMatchObject({ name: "Build a shop", folder: (folder as any).cwd });
    pack([{ type: "session_meta", payload: { ...(folder as object), instructions: "y".repeat(4_000_000) } }]);
    const joined = vi.spyOn(Buffer, "concat");
    expect(await listed()).toMatchObject({ name: "Untitled chat", folder: (folder as any).cwd });
    expect(Math.max(...joined.mock.results.map((r) => (r.value as Buffer).length))).toBeLessThanOrEqual(1024 * 1024); // one longer look when the name isn't in the first 128 KB
  });

  it("refuses an id that isn't a listed chat", async () => {
    await expect(all("../../secret")).rejects.toThrow("no longer there");
  });
});
