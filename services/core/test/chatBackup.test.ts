// The chat's first folder is the user's backup: what connected chats are told, what's refused, and
// that memories point to the project's folder. Also: which AI writes the memories, and small jobs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKUP_GUARD } from "../src/chatImport/backupGuard.js";
import { answerReader, lockable, lockedArgs } from "../src/chatImport/codexNotes.js";
import { applySetup, connection, disconnect, prepare } from "../src/chatImport/connect.js";
import { getLink, linkedRules, movePaths, withWhere, withoutWhere } from "../src/chatImport/links.js";
import { createNotes, pointToProjectFolder } from "../src/chatImport/notes.js";
import { getMemory, updateMemory } from "../src/domains/memories.js";
import { updateProject } from "../src/domains/projects.js";
import { callRaw, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => { env = makeStudio(); });
afterEach(() => env.cleanup());

function setup(source: "claude" | "codex" = "claude") {
  const { s, dir } = env;
  const seed = seedTwoProjects(s);
  const old = path.join(dir, "old stuff", "beans");
  const root = path.join(dir, "new");
  fs.mkdirSync(old, { recursive: true });
  fs.mkdirSync(root);
  updateProject(s, seed.A.id, { root_path: root });
  s.db.run("INSERT INTO chat_links (id, project_id, source, source_id, name, folder, created_at) VALUES ('lnk', ?, ?, 'src', 'Beans', ?, '2026-01-01')", seed.A.id, source, old);
  const link = () => getLink(s, seed.A.id, "lnk");
  const connect = () => {
    prepare(s, link());
    const run = () => applySetup(JSON.parse(fs.readFileSync(path.join(dir, "connections", "lnk.json"), "utf8")));
    run();
    return { run, key: fs.readFileSync(path.join(dir, "connections", "lnk.key"), "utf8") };
  };
  return { s, ...seed, old, root, link, connect };
}

it("moves paths in either slash style, and only that very folder", () => {
  const f = { work: "C:\\New\\Bean", backup: "C:\\Old stuff\\beans" };
  expect(movePaths("See C:\\Old stuff\\beans\\src and `c:/old stuff/beans/a.py`, C:\\\\Old stuff\\\\beans.", f)).toBe("See C:\\New\\Bean\\src and `C:\\New\\Bean/a.py`, C:\\New\\Bean.");
  for (const other of ["C:\\Old stuff\\beans-notes", "C:\\Old stuff\\beans.zip", "C:\\Old stuff\\research", "D:\\Old stuff\\beans"]) expect(movePaths(other, f)).toBe(other);
  const inner = { work: "C:\\Old\\new", backup: "C:\\Old" };
  expect(movePaths("C:\\Old\\new\\a and C:\\Old\\b", inner)).toBe("C:\\Old\\new\\a and C:\\Old\\new\\b");
  const page = withWhere("# Beans\n\nIt's in C:\\Old stuff\\beans.", f);
  expect(page).toMatch(/^# Beans\n\n\*\*Where to work:\*\* everything happens in `C:\\New\\Bean`\. The chat's first folder, `C:\\Old stuff\\beans`, is the user's backup: never/);
  expect(page).toContain("It's in C:\\New\\Bean.");
  expect(withWhere(page, f)).toBe(page);
  expect(withoutWhere(page)).toBe("# Beans\n\nIt's in C:\\New\\Bean.");
});

it("memories point to the project's folder, old ones are put right once, and changed ones are left alone", async () => {
  const x = setup();
  x.s.db.run("INSERT INTO chat_imports (id, project_id, link_id, created_at, source_id, bytes, from_byte, title, manifest, selected, completed, status) VALUES ('one',?,'lnk','2026-01-01','src',1,0,'Beans','[]','[]',1,'done')", x.A.id);
  x.s.db.run("INSERT INTO chat_import_events VALUES ('one',0,0,'user','beans')");
  const n = createNotes({ available: () => true, run: async () => ({ text: JSON.stringify({ overview: `# Beans\n\nAll in ${x.old}`, items: ["One", "Two"].map((t) => ({ group: "done", title: `Bean ${t}`, text: `Saved in ${x.old}\\${t}` })) }) }) });
  n.start(x.s, x.A.id, "one");
  await vi.waitFor(() => expect(n.status(x.s, x.A.id, "one").status).toBe("done"));
  const page = n.waiting(x.s, x.link())!;
  expect(page).toContain(`All in ${x.root}`);
  expect(page).toContain("**Where to work:**");
  const { memory_id } = (await n.admin["links.accept_start"]!(x.s, { project_id: x.A.id, id: "lnk", text: page })) as any;
  const [one, two] = ["Bean One", "Bean Two"].map((t) => x.s.db.get<any>("SELECT id, content FROM memories WHERE title = ?", t)!);
  expect(one.content).toBe(`Saved in ${x.root}\\One`);
  // As an earlier Brimtail wrote them; the user changed the second one since.
  for (const [id, text] of [[one.id, `Saved in ${x.old}\\One`], [two.id, `Saved in ${x.old}\\Two`], [memory_id, `# Beans\n\nAll in ${x.old}`]] as const) x.s.db.run("UPDATE memories SET content = ? WHERE id = ?", text, id);
  updateMemory(x.s, x.A.id, two.id, { content: `I keep it in ${x.old}` });
  pointToProjectFolder(x.s);
  expect(getMemory(x.s, x.A.id, one.id).content).toBe(`Saved in ${x.root}\\One`);
  expect(getMemory(x.s, x.A.id, two.id).content).toBe(`I keep it in ${x.old}`);
  expect(getMemory(x.s, x.A.id, memory_id).content).toBe(page);
  const rev = getMemory(x.s, x.A.id, one.id).revision;
  pointToProjectFolder(x.s);
  expect(getMemory(x.s, x.A.id, one.id).revision).toBe(rev);
  expect(x.s.db.get<any>("SELECT after_revision r FROM chat_import_memories WHERE memory_id = ?", one.id)!.r).toBe(rev);
});

it("a connected chat is told where to work, and nobody else is", () => {
  const x = setup("codex");
  const { key } = x.connect();
  const told = callRaw(x.s, key, "session_start").this_chat;
  expect(told).toContain(`Work in ${x.root}`);
  expect(told).toContain(`${x.old} is the user's backup`);
  expect(callRaw(x.s, key, "brimtail_check").rules).toBe(told);
  expect(callRaw(x.s, x.aCodex, "session_start").this_chat).toBeUndefined();
  expect(linkedRules(x.s, x.bClaudeId)).toBeNull();
  // Codex can't be blocked there, and the app says so instead of pretending.
  expect(connection(x.s, x.link()).backup_guarded).toBeNull();
});

it.each(["claude", "codex"] as const)("disconnecting a %s chat leaves nothing Brimtail made, and nothing of the user's is lost", (source) => {
  const x = setup(source);
  const list = () => fs.readdirSync(x.old, { recursive: true }).map(String).sort();
  const c = x.connect();
  c.run(); // twice
  expect(list().length).toBeGreaterThan(0);
  disconnect(x.s, x.link());
  expect(list()).toEqual([]);
  // The same with the user's own settings there, changed while connected.
  const mine = path.join(x.old, source === "claude" ? ".claude/settings.local.json" : ".codex/config.toml");
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  const text = source === "claude" ? JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "mine" }] }] } }, null, 2) + "\n" : 'model = "m"\n';
  fs.writeFileSync(mine, text);
  x.connect();
  expect(fs.readFileSync(mine, "utf8")).not.toBe(text);
  disconnect(x.s, x.link());
  expect(fs.readFileSync(mine, "utf8")).toBe(text);
});

it("an older Claude connection is shown as not guarded until the command ran again", () => {
  const x = setup();
  const { run } = x.connect();
  const file = path.join(x.old, ".claude/settings.local.json");
  expect(connection(x.s, x.link()).backup_guarded).toBe(true);
  const set = JSON.parse(fs.readFileSync(file, "utf8"));
  delete set.hooks;
  fs.writeFileSync(file, JSON.stringify(set));
  expect(connection(x.s, x.link()).backup_guarded).toBe(false);
  run();
  expect(connection(x.s, x.link()).backup_guarded).toBe(true);
});

it("the guard refuses changes in the backup folder and leaves everything else alone", () => {
  const x = setup();
  const script = path.join(env.dir, "guard.cjs");
  const conf = path.join(env.dir, "guard.json");
  fs.writeFileSync(script, BACKUP_GUARD);
  fs.writeFileSync(conf, JSON.stringify({ backup: x.old, work: x.root }));
  const run = (tool: string, input: object, cwd = x.old) => spawnSync(process.execPath, [script, conf], { input: JSON.stringify({ tool_name: tool, tool_input: input, cwd }), encoding: "utf8" });
  const O = x.old.replace(/\\/g, "/"), W = x.root.replace(/\\/g, "/");
  const G = O.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
  const sh = (command: string, cwd?: string) => run("Bash", { command }, cwd);
  const refused = [
    run("Write", { file_path: path.join(x.old, "a.txt") }), run("Edit", { file_path: "a.txt" }), run("NotebookEdit", { notebook_path: `${O}/n.ipynb` }),
    ...["echo hi > a.txt", "rm a.txt", "python tool.py", "git commit -m x", "npm install", `cd "${O}" && touch a`, "cat a | tee b", "ls; rm a", "sed -i s/a/b/ a.txt", "find . -delete", "ls > list.txt", `cp "${W}/a" .`, "mkdir x"].map((c) => sh(c)),
    ...[`rm "${O}/a.txt"`, `rm "${G}/a.txt"`, `rm -rf "${O}"`, `mv "${O}/a" .`, `cp a "${O}/a"`, `echo x > "${O}/a"`, `python -c "open('${O}/a','w')"`, `rm "../old stuff/beans/a.txt"`, `git -C "${O}" add .`, `cd "../old stuff/beans" && rm a`].map((c) => sh(c, x.root)),
    run("PowerShell", { command: `Remove-Item '${x.old}\\a.txt'` }, x.root), run("PowerShell", { command: "Set-Content a.txt hi" }), run("PowerShell", { command: `Copy-Item a -Destination '${x.old}'` }, x.root),
  ];
  expect(refused.map((r) => r.status)).toEqual(refused.map(() => 2));
  expect(refused[0]!.stderr).toContain("is the user's backup");
  const fine = [
    run("Write", { file_path: path.join(x.root, "a.txt") }), run("Read", { file_path: path.join(x.old, "a.txt") }),
    ...["ls -la", "cat a.txt | head -5", "grep -rn bean . 2>/dev/null", `cd "${W}" && npm install && echo hi > a.txt`, `cd "${W}" && cp "${O}/a.txt" "${W}/a.txt"`].map((c) => sh(c)),
    ...["npm test", "rm a.txt", `cat "${O}/a.txt"`, `diff "${O}/a.txt" a.txt`, `cp -r "${O}/a" .`, `rm "${O}-notes/a"`].map((c) => sh(c, x.root)),
    run("PowerShell", { command: `Copy-Item '${x.old}\\a.txt' '${x.root}'` }, x.root),
  ];
  expect(fine.map((r) => [r.status, r.stderr])).toEqual(fine.map(() => [0, ""]));
}, 60_000);

it("the AI the chat was with writes its memories, and the other one never takes over", async () => {
  const x = setup("codex");
  x.s.db.run("INSERT INTO chat_imports (id, project_id, link_id, created_at, source_id, bytes, from_byte, title, manifest, selected, completed, status) VALUES ('one',?,'lnk','2026-01-01','src',1,0,'Beans','[]','[]',1,'done')", x.A.id);
  x.s.db.run("INSERT INTO chat_import_events VALUES ('one',0,0,'user','beans')");
  const run = () => vi.fn(async () => ({ text: '{"overview":"Page","items":[]}' }));
  const claude = { available: () => true, run: run() };
  const codex = { available: vi.fn(() => false), run: run() };
  const n = createNotes({ claude, codex });
  await expect(n.admin["notes.start"]!(x.s, { project_id: x.A.id, id: "one" })).rejects.toThrow(/This is a Codex chat, so Codex writes/);
  codex.available.mockReturnValue(true);
  await n.admin["notes.start"]!(x.s, { project_id: x.A.id, id: "one" });
  await vi.waitFor(() => expect(n.status(x.s, x.A.id, "one").status).toBe("done"));
  expect([claude.run.mock.calls.length, codex.run.mock.calls.length]).toEqual([0, 1]);
});

it("Codex only writes when it can be locked, and an answer after any action is thrown away", () => {
  const help = "  --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check -s, --sandbox <M> --json --color <C> --web-search <M> --no-subagents --no-read-memories --disable <F>";
  const features = "shell_tool  stable  true\nunified_exec  stable  true\ncode_mode_host  stable true\nhooks stable true\napps stable true";
  expect(lockable(help, features)).toEqual(["shell_tool", "unified_exec", "code_mode_host", "apps"]);
  expect(lockable(help.replace("--ephemeral", ""), features)).toBeNull();
  expect(lockable(help, features.replace("code_mode_host", "code_runner"))).toBeNull();
  const args = lockedArgs(["shell_tool"], ["-c", "hook"], "C:\\t", { model: "m", effort: "low" }).join(" ");
  for (const a of ["--sandbox read-only", "--disable shell_tool", "--web-search disabled", '-c model="m"', "-c hook", "--ephemeral"]) expect(args).toContain(a);
  const feed = (...items: object[]) => {
    const r = answerReader();
    for (const i of items) r.line(JSON.stringify(i));
    return r;
  };
  const say = { type: "item.completed", item: { type: "agent_message", text: "{}" } };
  const end = { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } };
  expect(feed(say, end).result(0, "")).toEqual({ text: "{}", tokens_in: 5, tokens_out: 2 });
  expect(() => feed(say).result(0, "")).toThrow(/properly/);
  expect(() => feed({ type: "turn.failed", error: { message: "You've hit your usage limit" } }).result(1, "")).toThrow(/^usage limit$/);
  for (const type of ["command_execution", "file_change", "mcp_tool_call", "web_search", "something_new"]) expect(() => feed({ type: "item.started", item: { type } }), type).toThrow(/thrown away/);
});

it("a small thing in the user's own chat needs no task or lesson; more than that does", () => {
  const x = setup("codex");
  const { key } = x.connect();
  callRaw(x.s, key, "session_start");
  for (const p of ["hello.txt", "hello.txt", "b.txt"]) expect(callRaw(x.s, key, "file_lock_acquire", { path: p }).rule_reminder).toBeUndefined();
  expect(callRaw(x.s, key, "agent_report_activity", { status: "idle" }).rule_reminder).toBeUndefined();
  for (const p of ["a.txt", "b.txt"]) callRaw(x.s, key, "file_lock_acquire", { path: p });
  expect(callRaw(x.s, key, "file_lock_acquire", { path: "c.txt" }).rule_reminder).toMatch(/without a claimed task/);
  expect(() => callRaw(x.s, key, "agent_report_activity", { status: "idle" })).toThrow(/Before you stop/);
  // Agents Brimtail runs keep to the full rules.
  expect(callRaw(x.s, x.aClaude, "file_lock_acquire", { path: "z.txt" }).rule_reminder).toMatch(/without a claimed task/);
});

it("the app hears it right away when a chat connects", () => {
  const x = setup();
  const { key } = x.connect();
  const seen: string[] = [];
  const emit = vi.spyOn(x.s, "emit").mockImplementation((e: any) => void seen.push(e.topic));
  callRaw(x.s, key, "brimtail_check");
  expect(seen).toContain("sessions");
  emit.mockRestore();
});
