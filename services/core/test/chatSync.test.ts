// Connected chats end to end on sample folders: updates, undo, delete, files, the connection and
// the Brimtail commands. The app's own objects are used; no AI and no network.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { agentToolList } from "../src/agentApi.js";
import { applySetup } from "../src/chatImport/connect.js";
import { copyDone, scanFiles } from "../src/chatImport/files.js";
import { getLink } from "../src/chatImport/links.js";
import { createNotes, notes } from "../src/chatImport/notes.js";
import { listChats } from "../src/chatImport/readers.js";
import { updateMemory } from "../src/domains/memories.js";
import { updateProject } from "../src/domains/projects.js";
import { callRaw, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let keepHome: string | undefined;
beforeEach(() => {
  env = makeStudio();
  keepHome = process.env.BRIMTAIL_AGENT_HOME;
  process.env.BRIMTAIL_AGENT_HOME = path.join(env.dir, "home");
  vi.spyOn(notes, "available").mockResolvedValue(false); // never the real Claude
});
afterEach(() => {
  process.env.BRIMTAIL_AGENT_HOME = keepHome;
  vi.restoreAllMocks();
  env.cleanup();
});

const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (f: string) => fs.readFileSync(f, "utf8");
const claudeId = (n: number) => `1111111${n}-1111-4111-8111-111111111111`;

function setup(source: "claude" | "codex" = "claude") {
  const { s, dir } = env;
  const seed = seedTwoProjects(s);
  const old = path.join(dir, "old folder");
  const root = path.join(dir, "new");
  fs.mkdirSync(old);
  fs.mkdirSync(root);
  updateProject(s, seed.A.id, { root_path: root });
  const file = source === "claude" ? path.join(dir, "home/.claude/projects/x", `${claudeId(1)}.jsonl`) : path.join(dir, "home/.codex/sessions/2026/11/03/rollout-2026-22222222-2222-7222-8222-222222222222.jsonl");
  let n = 0;
  const line = (role: string, text: string) =>
    source === "claude"
      ? { type: role, uuid: `u${++n}`, parentUuid: n > 1 ? `u${n - 1}` : null, cwd: old, timestamp: `2026-11-02T10:00:${String(n).padStart(2, "0")}Z`, entrypoint: "claude-desktop", message: { role, content: role === "user" ? text : [{ type: "text", text }] } }
      : { timestamp: `2026-11-02T10:00:${String(++n).padStart(2, "0")}Z`, type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } };
  const say = (role: string, text: string) => fs.appendFileSync(file, JSON.stringify(line(role, text)) + "\n");
  put(file, source === "codex" ? JSON.stringify({ timestamp: "2026-11-02T10:00:00Z", type: "session_meta", payload: { id: "22222222-2222-7222-8222-222222222222", cwd: old, originator: "Codex Desktop", source: "vscode" } }) + "\n" : "");
  say("user", "Make a bean counter");
  say("assistant", "Done, it counts beans");
  const rpc = async (m: string, a: object = {}, p = seed.A.id): Promise<any> => ADMIN[m]!(s, { project_id: p, ...a });
  const finished = (id: string) => vi.waitFor(async () => expect((await rpc("imports.get", { id })).status).toBe("done"));
  const connect = async () => {
    const [c] = await rpc("chats.list");
    const pre = await rpc("chats.preview", { id: c.id });
    const r = await rpc("imports.start", { preview_id: pre.id });
    await finished(r.id);
    return r.link_id as string;
  };
  return { s, ...seed, old, root, file, say, rpc, finished, connect };
}

it("shows only the user's own chats, never a run Brimtail started, and refuses importing one", async () => {
  const x = setup();
  const brimtail = (n: number, text: string) =>
    put(path.join(env.dir, "home/.claude/projects/y", `${claudeId(n)}.jsonl`), JSON.stringify({ type: "user", uuid: "a", parentUuid: null, cwd: "C:\\x", timestamp: "2026-11-02T10:00:00Z", message: { role: "user", content: text } }) + "\n");
  brimtail(2, 'You are Claude, working for the user in the Brimtail Studio project "Other".\nGo.');
  brimtail(3, "Another run that Brimtail knows by its id");
  const helper = path.join(env.dir, "home/.codex/sessions/2026/11/03/rollout-1-33333333-3333-7333-8333-333333333333.jsonl");
  put(helper, JSON.stringify({ type: "session_meta", payload: { id: "h", source: { subagent: "review" } } }) + "\n");
  const all = await listChats({ claude: path.join(env.dir, "home/.claude"), codex: path.join(env.dir, "home/.codex") });
  expect(all.map((c) => c.name).sort()).toEqual(["Another run that Brimtail knows by its id", "Make a bean counter"]);
  x.s.db.run("UPDATE sessions SET cli_session = ?, managed = 1 WHERE id = ?", claudeId(3), x.aClaudeId);
  const list = await x.rpc("chats.list");
  expect(list.map((c: any) => c.name)).toEqual(["Make a bean counter"]);
  const hidden = all.find((c) => c.name.startsWith("Another"))!;
  await expect(x.rpc("chats.preview", { id: hidden.id })).rejects.toThrow();
});

it("finds a chat's folder after it was renamed, also when the chat ended in a subfolder", async () => {
  const x = setup();
  const now = path.join(env.dir, "renamed");
  const row = (cwd: string, n: number) => JSON.stringify({ type: "user", uuid: `r${n}`, parentUuid: null, cwd, timestamp: "2026-11-02T10:00:00Z", message: { role: "user", content: "hi" } });
  put(path.join(env.dir, "home/.claude/projects", now.replace(/[^a-z0-9]/gi, "-"), `${claudeId(4)}.jsonl`), [row(x.old, 1), row(now, 2), row(path.join(now, "src"), 3)].join("\n") + "\n");
  expect((await x.rpc("chats.list")).map((c: any) => c.folder).sort()).toEqual([x.old, now].sort());
});

it("an update brings only what's new, shows it first, and can be taken back", async () => {
  const x = setup();
  const id = await x.connect();
  expect((await x.rpc("chats.list"))[0].link_id).toBe(id);
  expect(await x.rpc("links.check", { id })).toMatchObject({ messages: 0 });
  await expect(x.rpc("links.undo", { id })).rejects.toThrow(/first import/);
  // A second import of the same chat is an update, not a copy.
  const again = await x.rpc("chats.preview", { id: (await x.rpc("chats.list"))[0].id });
  await expect(x.rpc("imports.start", { preview_id: again.id })).rejects.toThrow(/already connected/);

  x.say("user", "Now count tea too");
  fs.appendFileSync(x.file, '{"type":"assistant","uuid":"u4"'); // the app is still writing this line
  const found = await x.rpc("links.check", { id });
  expect(found.messages).toBe(1);
  expect((await x.rpc("links.read", { id })).entries).toHaveLength(2); // nothing added yet
  const r = await x.rpc("imports.start", { preview_id: found.id });
  await x.finished(r.id);
  await expect(x.rpc("imports.start", { preview_id: found.id })).rejects.toThrow();
  expect((await x.rpc("links.read", { id })).entries.map((e: any) => e.text)).toEqual(["Make a bean counter", "Done, it counts beans", "Now count tea too"]);
  fs.writeFileSync(x.file, read(x.file).replace('{"type":"assistant","uuid":"u4"', ""));
  x.say("assistant", "Tea is counted");
  expect((await x.rpc("links.check", { id })).messages).toBe(1); // the line that was cut off then

  await x.rpc("links.undo", { id });
  expect((await x.rpc("links.read", { id })).entries).toHaveLength(2);
  expect((await x.rpc("links.check", { id })).messages).toBe(2);
  for (const m of ["links.check", "links.undo", "links.delete", "links.read", "links.connect", "files.chat_scan", "files.chat_copy"]) await expect(x.rpc(m, { id }, x.B.id), m).rejects.toThrow();
});

it("undo and delete take back exactly what the import wrote, and keep what the user changed", async () => {
  const x = setup();
  const id = await x.connect();
  const round = () => x.s.db.get<any>("SELECT id FROM chat_imports ORDER BY created_at DESC, rowid DESC")!.id;
  const write = async (items: any[]) => {
    const n = createNotes({ available: () => true, run: async (p) => {
      const known = JSON.parse(p.split("\n").at(-1)!).known;
      return { text: JSON.stringify({ overview: "Page", items: items.map((i) => ({ ...i, ...(i.old ? { replaces: known.find((k: any) => k.title === i.old).ref } : {}) })) }) };
    } });
    n.start(x.s, x.A.id, round());
    await vi.waitFor(() => expect(n.status(x.s, x.A.id, round()).status).toBe("done"));
  };
  const titles = () => x.s.db.all<any>("SELECT title FROM memories WHERE project_id = ? ORDER BY title", x.A.id).map((m) => m.title);
  const before = titles();
  await write([{ group: "decision", title: "Beans one", text: "a" }, { group: "decision", title: "Beans two", text: "b" }]);
  x.say("user", "Beans one changed");
  const f = await x.rpc("links.check", { id });
  await x.finished((await x.rpc("imports.start", { preview_id: f.id })).id);
  await write([{ group: "decision", title: "Beans one new", text: "a2", old: "Beans one" }, { group: "bug", title: "Beans three", text: "c" }]);
  expect(titles()).toEqual([...before, "Beans one new", "Beans three", "Beans two"].sort());
  expect(await x.rpc("links.undo", { id })).toMatchObject({ memories: 1, restored: 1, kept: 0 });
  expect(titles()).toEqual([...before, "Beans one", "Beans two"].sort());
  updateMemory(x.s, x.A.id, x.s.db.get<any>("SELECT id FROM memories WHERE title = 'Beans two'")!.id, { content: "mine now" });
  const chat = read(x.file);
  expect(await x.rpc("links.delete", { id })).toMatchObject({ memories: 1, kept: 1 });
  expect(titles()).toEqual([...before, "Beans two"].sort());
  for (const t of ["chat_links", "chat_imports", "chat_import_events", "chat_notes"]) expect(x.s.db.get<any>(`SELECT COUNT(*) n FROM ${t}`)!.n, t).toBe(0);
  expect(read(x.file)).toBe(chat);
  expect(fs.readdirSync(path.join(env.dir, "backups")).filter((b) => b.startsWith("before-import")).length).toBeGreaterThan(0);
});

it("copies the files once, asks about conflicts, leaves keys out, and can be undone", async () => {
  const x = setup();
  const id = await x.connect();
  put(path.join(x.old, "src/a.txt"), "a");
  put(path.join(x.old, "same.txt"), "same");
  put(path.join(x.old, "both.txt"), "old version");
  put(path.join(x.old, "keep.txt"), "old keep");
  put(path.join(x.old, ".mcp.json"), "{}");
  put(path.join(x.old, ".codex/config.toml"), '[mcp_servers.older-app.env]\nOLDER_SESSION_TOKEN = "k"\n'); // another app's key stays behind too
  for (const f of ["node_modules/m/i.js", ".venv/Lib/venv/a.py", "tools/__pycache__/a.pyc", "Cargo.toml", "target/a", "sub/.git/HEAD"]) put(path.join(x.old, f), "x");
  put(path.join(x.root, "same.txt"), "same");
  put(path.join(x.root, "both.txt"), "new version!");
  put(path.join(x.root, "keep.txt"), "my keep");
  const scan = await x.rpc("files.chat_scan", { id });
  expect(scan).toMatchObject({ state: "ready", added_count: 7, changed_count: 2 });
  expect([...scan.left_out].sort()).toEqual([".codex/config.toml (connection settings)", ".mcp.json (connection settings)"]);
  await expect(x.rpc("files.chat_copy", { id, replace: ["../evil"] })).rejects.toThrow();
  await x.rpc("files.chat_copy", { id, replace: ["both.txt"] });
  await copyDone(id);
  expect((await x.rpc("files.chat_status", { id })).last).toMatchObject({ status: "done", added: 7, replaced: 1 });
  expect([read(path.join(x.root, "src/a.txt")), read(path.join(x.root, "both.txt")), read(path.join(x.root, "keep.txt"))]).toEqual(["a", "old version", "my keep"]);
  expect(fs.existsSync(path.join(x.root, ".mcp.json"))).toBe(false);
  expect(x.s.db.get<any>("SELECT COUNT(*) n FROM snapshots WHERE project_id = ?", x.A.id)!.n).toBe(1);
  // Afterwards only what's new in the old folder since then.
  await new Promise((r) => setTimeout(r, 30));
  fs.rmSync(path.join(x.root, "src/a.txt"));
  put(path.join(x.old, "later.txt"), "later");
  const later = await scanFiles(x.s, getLink(x.s, x.A.id, id));
  expect([later.added.map((f) => f.path), later.changed]).toEqual([["later.txt"], []]);
  // A file an earlier Brimtail left out is old too, but never came over: it still counts.
  const list = path.join(env.dir, "chat-copies", fs.readdirSync(path.join(env.dir, "chat-copies"))[0]!, "files.jsonl");
  const all = read(list);
  fs.writeFileSync(list, all.split("\n").filter((l) => !l.includes(".venv")).join("\n"));
  fs.rmSync(path.join(x.root, ".venv"), { recursive: true });
  expect((await scanFiles(x.s, getLink(x.s, x.A.id, id))).added.map((f) => f.path).sort()).toEqual([".venv/Lib/venv/a.py", "later.txt"]);
  // Undo: the copy goes, the replaced file comes back, changed work stays.
  put(path.join(x.root, "src/a.txt"), "worked on this");
  expect(await x.rpc("files.chat_undo", { id })).toMatchObject({ removed: 5, restored: 1, kept: ["src/a.txt"] });
  expect(read(path.join(x.root, "both.txt"))).toBe("new version!");
  expect(read(path.join(x.old, "both.txt"))).toBe("old version");
});

it("doesn't copy from the project's own folder, a whole user folder, or while an agent works", async () => {
  const x = setup();
  const id = await x.connect();
  const folder = (f: string) => x.s.db.run("UPDATE chat_links SET folder = ? WHERE id = ?", f, id);
  const state = async () => (await x.rpc("files.chat_scan", { id })).state;
  folder(x.root);
  expect(await state()).toBe("same");
  folder(path.parse(x.root).root);
  expect(await state()).toBe("too_wide");
  folder(path.join(env.dir, "gone"));
  expect(await state()).toBe("missing");
  await expect(x.rpc("files.chat_copy", { id })).rejects.toThrow();
  // The project's folder inside the chat's folder is never copied into itself.
  folder(env.dir);
  put(path.join(x.root, "inner.txt"), "i");
  const s = await scanFiles(x.s, getLink(x.s, x.A.id, id));
  expect(s.added.some((f) => f.path.startsWith("new/"))).toBe(false);
});

it.each(["claude", "codex"] as const)("connects a %s chat with a command that never shows the key, and disconnects cleanly", async (source) => {
  const x = setup(source);
  const id = await x.connect();
  const cfg = path.join(x.old, source === "claude" ? ".mcp.json" : ".codex/config.toml");
  const mine = source === "claude" ? '{"mcpServers":{"other":{"command":"x"}}}' : 'model = "m"\n';
  put(cfg, mine);
  const made = await x.rpc("links.connect", { id });
  expect(made.state).toBe("ready");
  const key = read(path.join(env.dir, "connections", `${id}.key`));
  expect(key).toMatch(/^bts_/);
  expect(JSON.stringify(made)).not.toContain(key);
  const file = /--connect "(.+)"$/.exec(made.command)![1]!;
  expect(applySetup(JSON.parse(read(file))).join()).toContain("Updated");
  applySetup(JSON.parse(read(file))); // twice changes nothing more
  expect(read(cfg)).not.toContain(key);
  expect(read(cfg)).toContain(source === "claude" ? '"other"' : 'model = "m"');
  if (source === "claude") expect(JSON.parse(read(path.join(x.old, ".claude/settings.local.json"))).permissions.additionalDirectories).toEqual([x.root]);
  else expect(read(cfg).match(/writable_roots/g)).toHaveLength(1);
  expect((await x.rpc("links.connection", { id })).state).toBe("waiting");
  const check = callRaw(x.s, key, "brimtail_check");
  expect(check).toMatchObject({ connected: true, project: "Project A", work_in: x.root });
  expect((await x.rpc("links.connection", { id })).state).toBe("connected");
  await x.rpc("links.disconnect", { id });
  expect(read(cfg)).not.toMatch(/brimtail/i);
  expect(read(cfg)).toContain(source === "claude" ? "other" : 'model = "m"');
  expect(() => callRaw(x.s, key, "brimtail_check")).toThrow();
  expect(() => applySetup(JSON.parse(JSON.stringify({ agent: source, chat_folder: x.old, key_file: path.join(env.dir, "connections", `${id}.key`) })))).toThrow(/removed/);
});

it("stops before writing anything when a settings file is broken", async () => {
  const x = setup();
  const id = await x.connect();
  put(path.join(x.old, ".claude/settings.local.json"), "{ broken");
  const made = await x.rpc("links.connect", { id });
  expect(() => applySetup(JSON.parse(read(/--connect "(.+)"$/.exec(made.command)![1]!)))).toThrow(/nothing was changed/);
  expect(fs.existsSync(path.join(x.old, ".mcp.json"))).toBe(false);
});

it("Brimtail sync: looks first, saves after the yes, and only ever reaches its own chat", async () => {
  const x = setup();
  const id = await x.connect();
  await x.rpc("links.connect", { id });
  const key = read(path.join(env.dir, "connections", `${id}.key`));
  const names = (session: string) => agentToolList(x.s, x.A.id, session).map((t) => t.name).filter((n) => n.startsWith("brimtail_"));
  expect(names(x.s.db.get<any>("SELECT session_id s FROM chat_links")!.s)).toEqual(["brimtail_sync", "brimtail_check", "brimtail_help"]);
  expect(names(x.aClaudeId)).toEqual([]);
  await expect(callRaw(x.s, x.aClaude, "brimtail_sync")).rejects.toThrow(/isn't connected/);
  expect(callRaw(x.s, key, "brimtail_help").commands).toHaveLength(3);
  callRaw(x.s, key, "session_start");
  x.say("user", "Count tea");
  put(path.join(x.old, "tea.txt"), "tea");
  callRaw(x.s, x.aCodex, "memory_create", { title: "Codex decided on green", content: "Green it is", category: "architecture_decision" });
  const look = await callRaw(x.s, key, "brimtail_sync");
  expect(look.chat_to_project).toMatchObject({ new_messages: 1, new_files: 1, changed_files: 0 });
  expect(JSON.stringify(look.project_to_chat)).toContain("Codex decided on green");
  expect((await x.rpc("links.read", { id })).entries).toHaveLength(2);
  await expect(callRaw(x.s, key, "brimtail_sync", { key: "preview_fake" })).rejects.toThrow();
  const done = await callRaw(x.s, key, "brimtail_sync", { key: look.chat_to_project.key, files: true });
  expect(done.saved).toEqual({ new_messages: 1, new_pictures: 0 });
  await copyDone(id);
  expect(read(path.join(x.root, "tea.txt"))).toBe("tea");
  await vi.waitFor(async () => expect((await x.rpc("links.read", { id })).entries).toHaveLength(3));
  expect(JSON.stringify((await callRaw(x.s, key, "brimtail_sync")).project_to_chat)).not.toContain("green");
});

it("agents can search the project's imported chats, and nothing of another project's", async () => {
  const x = setup();
  await x.connect();
  const found = callRaw(x.s, x.aCodex, "imported_chat_search", { query: "counts beans" });
  expect(found.results).toHaveLength(1);
  const { ref } = found.results[0];
  expect(callRaw(x.s, x.aCodex, "imported_chat_read", { ref }).entries.map((e: any) => e.text)).toContain("Make a bean counter");
  expect(callRaw(x.s, x.bClaude, "imported_chat_search", { query: "beans" }).results).toEqual([]);
  expect(() => callRaw(x.s, x.bClaude, "imported_chat_read", { ref })).toThrow();
  expect(callRaw(x.s, x.aCodex, "imported_chat_search", { query: "100%_" }).results).toEqual([]);
});

it("the real command works as its own program", async () => {
  const main = path.resolve("services/core/dist/main.mjs");
  if (!fs.existsSync(main)) return;
  const r = spawnSync("node", [main, "--connect", path.join(env.dir, "none.json")], { encoding: "utf8" });
  if (/BRIMTAIL_ADMIN_SECRET/.test(r.stderr)) return; // an older build
  expect([r.status, r.stderr]).toEqual([1, expect.stringContaining("removed in Brimtail")]);
});
