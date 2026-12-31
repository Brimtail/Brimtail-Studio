import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNotes, estimate, hasToolFreeOptions, parseNotes, parts, safeArgs, toolProbe } from "../src/chatImport/notes.js";
import { updateManagedSettings } from "../src/managed.js";
import { updateMemory } from "../src/domains/memories.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => { env = makeStudio(); });
afterEach(() => env.cleanup());
const answer = (overview: string, items: any[]) => ({ text: JSON.stringify({ overview, items }), tokens_in: 100, tokens_out: 10, model: "m" });

function setup(run: (prompt: string, signal: AbortSignal, model: any) => Promise<{ text: string }>) {
  const { s } = env;
  const { A, B } = seedTwoProjects(s);
  s.db.run("INSERT INTO chat_links (id, project_id, source, source_id, name, created_at) VALUES ('lnk', ?, 'claude', 'src', 'Bean / Counter', '2026-01-01')", A.id);
  const round = (id: string, texts: [string, string][], from = 0) => {
    s.db.run("INSERT INTO chat_imports (id, project_id, link_id, created_at, source_id, bytes, from_byte, title, manifest, selected, completed, status) VALUES (?,?,'lnk',?,'src',1,?,'Beans','[]','[]',1,'done')", id, A.id, new Date(2026, 0, 1, 0, 0, from).toISOString(), from);
    texts.forEach(([kind, text], i) => s.db.run("INSERT INTO chat_import_events VALUES (?,?,?,?,?)", id, Math.floor(i / 2), i, kind, text));
  };
  const notes = createNotes({ available: () => true, run });
  return { s, A, B, round, notes, call: async (m: string, a: object = {}, p = A.id): Promise<any> => notes.admin[m]!(s, { project_id: p, id: "one", ...a }) };
}
const long = "I want an app that counts coffee beans. ".repeat(900); // about 36,000 characters
const done = (x: { call: (m: string, a?: object) => Promise<any> }, id = "one", status = "done") => vi.waitFor(async () => expect((await x.call("notes.status", { id })).status).toBe(status), { timeout: 15_000 });

const help = '--output-format --no-session-persistence --strict-mcp-config --disable-slash-commands --setting-sources\n  --tools <tools...>   Built-in tools to make available: "" for\n  none, "default" for the default set, or';
it("only runs Claude when it can really run without tools", async () => {
  expect(hasToolFreeOptions(help)).toBe(true);
  expect(hasToolFreeOptions("--tools --strict-mcp-config")).toBe(false);
  expect(hasToolFreeOptions(help.replace('"" for', '--other "" for'))).toBe(false);
  expect(hasToolFreeOptions(help.replace('"" for\n  none', '"" to disable all tools'))).toBe(true);
  expect(hasToolFreeOptions(help.replace("--tools", "--tools-required"))).toBe(false);
  expect(hasToolFreeOptions(help.replace("--strict-mcp-config", "--strict-mcp-config-disabled"))).toBe(false);
  expect(safeArgs[safeArgs.indexOf("--tools") + 1]).toBe("");
  const read = vi.fn(async () => help);
  const probe = toolProbe(read);
  expect(await Promise.all([probe("a", 1), probe("a", 1)])).toEqual([true, true]);
  read.mockResolvedValue("unsupported");
  expect(await probe("a", 2)).toBe(false);
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads bare JSON or one fenced block, cuts what's too long, leaves out nonsense and secrets", () => {
  const items = [{ group: "rule", title: "t", text: "x" }, { group: "gossip", title: "t", text: "x" }, { group: "bug", title: "", text: "x" }];
  const json = JSON.stringify({ overview: `o sk-${"b".repeat(30)}`, items });
  for (const v of [json, "```json\r\n" + json + "\r\n```"]) {
    const n = parseNotes(v);
    expect(n.items).toHaveLength(1);
    expect(n.overview).not.toContain("bbbbbb");
  }
  expect(() => parseNotes("comment " + json)).toThrow();
  expect(() => parseNotes('{"overview":""}')).toThrow();
  expect(parseNotes(JSON.stringify({ overview: "o".repeat(50_000), items: [] })).overview.length).toBeLessThanOrEqual(12_000);
});

it("saves the memories of every part with no limit, and continues after a usage limit without repeats", async () => {
  const seen: { prompt: string; model: any }[] = [];
  let limited = true;
  const x = setup(async (prompt, _s, model) => {
    seen.push({ prompt, model });
    if (seen.length === 2 && limited) throw Error("usage limit");
    return answer(`Overview ${seen.length}`, Array.from({ length: 90 }, (_, i) => ({ group: "decision", title: `Fact ${seen.length}-${i}`, text: `Text ${i}` })));
  });
  updateManagedSettings(x.s, x.A.id, { models: { claude: { model: "opus", effort: "high" } } } as any);
  x.round("one", [["user", long], ["file", "index.html"], ["user", long], ["agent", long]]);
  await x.call("notes.start");
  await done(x, "one", "limit");
  expect(await x.call("notes.status")).toMatchObject({ completed: 1, total: 3, memories: 90 });
  limited = false;
  await x.call("notes.start");
  await done(x);
  expect(await x.call("notes.status")).toMatchObject({ completed: 3, memories: 270 });
  expect(seen).toHaveLength(4);
  expect(seen[0]!.model).toMatchObject({ model: "opus", effort: "high" });
  expect(seen.map((p) => p.prompt).join("")).not.toContain("index.html");
  expect(seen.every((p) => p.prompt.includes("this chat's own connection to Brimtail Studio"))).toBe(true);
  const m = x.s.db.all<any>("SELECT * FROM memories WHERE title LIKE 'Fact %'");
  expect(m).toHaveLength(270);
  expect(m.every((r) => r.verification === "unverified" && r.path === "Imported chats/Bean Counter" && r.project_id === x.A.id)).toBe(true);
  await expect(x.call("notes.status", {}, x.B.id)).rejects.toThrow();
  await expect(x.call("notes.start", {}, x.B.id)).rejects.toThrow();
});

it("the start page waits for the user, later updates continue it and correct old facts, not ones the user changed", async () => {
  let reply = answer("First page", [{ group: "decision", title: "Coffee beans color", text: "The coffee beans are blue" }, { group: "rule", title: "Coffee beans size", text: "The coffee beans are big" }]);
  const prompts: string[] = [];
  const x = setup(async (p) => (prompts.push(p), reply));
  x.round("one", [["user", "coffee beans color blue size big"]]);
  await x.call("notes.start");
  await done(x);
  expect(x.s.db.get("SELECT 1 FROM memories WHERE title LIKE 'Start here%'")).toBeUndefined();
  await expect(x.call("links.accept_start", { id: "lnk", text: "x" }, x.B.id)).rejects.toThrow();
  const { memory_id } = await x.call("links.accept_start", { id: "lnk", text: "My own page" });
  await expect(x.call("links.accept_start", { id: "lnk", text: "again" })).rejects.toThrow();
  expect(x.s.db.get<any>("SELECT pinned, title FROM memories WHERE id = ?", memory_id)).toEqual({ pinned: 1, title: "Start here: Bean / Counter" });

  const size = x.s.db.get<any>("SELECT id FROM memories WHERE title = 'Coffee beans size'")!.id;
  updateMemory(x.s, x.A.id, size, { content: "The user says medium" });
  x.round("two", [["user", "coffee beans color is red now, size small"]], 10);
  reply = answer("", []);
  const known = () => JSON.parse(prompts.at(-1)!.split("\n").at(-1)!).known as any[];
  // Every known memory offered as a replacement: only the untouched one may be.
  const run = vi.fn(async (p: string) => {
    prompts.push(p);
    return answer("Second page", known().map((k) => ({ group: "decision", title: `${k.title} v2`, text: "now red", replaces: k.ref })));
  });
  const again = createNotes({ available: () => true, run });
  again.start(x.s, x.A.id, "two");
  await vi.waitFor(() => expect(again.status(x.s, x.A.id, "two").status).toBe("done"));
  expect(JSON.parse(prompts.at(-1)!.split("\n").at(-1)!).overview).toBe("My own page");
  expect(known().map((k) => [k.title, k.can_replace]).sort()).toEqual([["Coffee beans color", true], ["Coffee beans size", false]]);
  const now = x.s.db.all<any>("SELECT title, content FROM memories WHERE title LIKE 'Coffee%' ORDER BY title").map((m) => [m.title, m.content]);
  expect(now).toEqual([["Coffee beans color v2", "now red"], ["Coffee beans size", "The user says medium"], ["Coffee beans size v2", "now red"]]);
  expect(x.s.db.get<any>("SELECT content FROM memories WHERE id = ?", memory_id)!.content).toBe("Second page");
});

it("pausing saves nothing of the open part; a broken answer is asked for once more", async () => {
  let n = 0;
  const x = setup(async (_p, signal) => {
    if (++n === 1) await new Promise((r) => signal.addEventListener("abort", r));
    return n === 2 || n === 1 ? answer("Late", [{ group: "bug", title: "Late", text: "x" }]) : { text: "sorry" };
  });
  x.round("one", [["user", "hello beans"]]);
  await x.call("notes.start");
  await vi.waitFor(() => expect(n).toBe(1));
  await x.call("notes.pause");
  expect(await x.call("notes.status")).toMatchObject({ status: "paused", completed: 0, memories: 0 });
  await new Promise((r) => setTimeout(r, 20));
  expect(await x.call("notes.status")).toMatchObject({ status: "paused", memories: 0 });
  n = 2;
  await x.call("notes.start");
  await done(x, "one", "error");
  expect(n).toBe(4);
});

it("a chat imported without memories is written from its oldest part on, in order", async () => {
  const seen: string[] = [];
  const x = setup(async (p) => (seen.push(JSON.parse(p.split("\n").at(-1)!).part), answer(`Page ${seen.length}`, [])));
  x.round("one", [["user", "first beans"]]);
  x.round("two", [["user", "second beans"]], 10);
  x.round("three", [["file", "only-a-file"]], 20);
  const link = x.s.db.get<any>("SELECT * FROM chat_links");
  expect(x.notes.linkStatus(x.s, link)).toMatchObject({ status: "none", completed: 0, total: 2 });
  await x.call("notes.start", { id: "three" });
  await vi.waitFor(() => expect(x.notes.linkStatus(x.s, link)).toMatchObject({ status: "done", completed: 2, total: 2 }));
  expect(seen).toEqual(["user: first beans\n", "user: second beans\n"]);
  expect(x.notes.waiting(x.s, link)).toBe("Page 2");
});

it("reads only the newest of the app's own summaries, and every message whole", () => {
  const x = setup(async () => ({ text: "" }));
  x.round("one", [["summary", "OLD"], ["user", "u".repeat(95_000)], ["summary", "NEW"], ["agent", "END"]]);
  const all = [...parts(x.s, x.A.id, "one")];
  expect(all.every((p) => p.length <= 40_000)).toBe(true);
  const text = all.join("");
  expect(text).not.toContain("OLD");
  expect(text).toContain("NEW");
  expect(text).toContain("END");
  expect(text.match(/u{100,}/g)!.join("").length).toBeGreaterThanOrEqual(95_000);
  expect(estimate(95_000).parts).toBe(3);
});
