// Connects the user's own Claude or Codex chat to a project. Brimtail makes a key for this one
// project and keeps it in its data folder; the user runs one command (or lets Brimtail run it) that adds
// the connection to the settings in the chat's own folder. The key is never in the command or in
// those settings, only the place where it's kept.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { conflict, invalid } from "../errors.js";
import { USER, type Studio } from "../studio.js";
import { mcpShimPath } from "../mcpConfig.js";
import { nodeCommand } from "../tools.js";
import { authorizeSession, getProject, getSession, hashToken, revokeSession } from "../domains/projects.js";
import { sameFolder } from "./files.js";
import { BACKUP_GUARD } from "./backupGuard.js";
import { chatFolders, getLink, type Link } from "./links.js";

/** What the command does, written down for it. No key in here. */
interface Setup {
  agent: "claude" | "codex";
  chat_folder: string;
  project_folder: string;
  server: string;
  shim: string;
  /** The Node.js to run, when it's Brimtail's own (missing = "node"). */
  node?: string;
  key_file: string;
  data_dir: string;
  backup_dir: string;
  /** Claude: the hook that keeps the chat's first folder as it is (backupGuard.ts), and its settings. */
  guard?: { script: string; conf: string };
}
const dirOf = (s: Studio) => path.join(s.dataDir, "connections");
const setupFile = (s: Studio, link: Link) => path.join(dirOf(s), `${link.id}.json`);
const keyFile = (s: Studio, link: Link) => path.join(dirOf(s), `${link.id}.key`);

const configFiles = (x: Pick<Setup, "agent" | "chat_folder">) =>
  x.agent === "claude"
    ? { server: path.join(x.chat_folder, ".mcp.json"), access: path.join(x.chat_folder, ".claude", "settings.local.json") }
    : { server: path.join(x.chat_folder, ".codex", "config.toml"), access: null };

const readText = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "") : null);
function readJson(file: string): any {
  const text = readText(file);
  if (!text?.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {}
  throw new Error(`${file} isn't valid JSON. Fix or remove it first; nothing was changed.`);
}
function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.brimtail-new`;
  fs.writeFileSync(temp, text, "utf8");
  fs.renameSync(temp, file);
}
const jsonText = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
const list2 = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
const marks = (server: string) => [`# >>> ${server} (written by Brimtail Studio for a connected chat)`, `# <<< ${server}`] as const;
function withoutBlock(text: string, server: string) {
  const [a, b] = marks(server);
  const from = text.indexOf(a);
  const to = text.indexOf(b);
  return from === -1 || to < from ? text : (text.slice(0, from).trimEnd() + "\n" + text.slice(to + b.length).trimStart()).trim();
}

const guardCommand = (g: NonNullable<Setup["guard"]>, node = "node") => `${node === "node" ? node : `"${node.replace(/\\/g, "/")}"`} ${[g.script, g.conf].map((p) => `"${p.replace(/\\/g, "/")}"`).join(" ")}`;
const isGuard = (h: any, x: Setup) => Array.isArray(h?.hooks) && h.hooks.some((k: any) => typeof k?.command === "string" && k.command.includes(path.basename(x.key_file, ".key") + ".guard.json"));
const mine = (text: string | null, x: Setup) => !!text?.includes(x.server);

/** The settings files that only exist because of this connection: they're removed again with it. */
function madeByUs(x: Setup): string[] {
  const kept = path.join(x.backup_dir, "made.json");
  const known = readText(kept);
  if (known) return JSON.parse(known);
  const copies = fs.existsSync(x.backup_dir) ? fs.readdirSync(x.backup_dir) : [];
  const { server, access } = configFiles(x);
  // Brimtail keeps a copy of every file it changes: none means there was no file before.
  return [server, access].filter((f): f is string => !!f && (!fs.existsSync(f) || (mine(readText(f), x) && !copies.some((c) => c.endsWith(`-${path.basename(f)}`)))));
}

/** Adds the connection to the chat folder's settings. Everything else in those files stays; copies are kept. */
export function applySetup(x: Setup): string[] {
  if (!fs.existsSync(x.chat_folder)) throw new Error(`The chat's folder isn't there: ${x.chat_folder}`);
  if (!fs.existsSync(x.key_file)) throw new Error("This connection was removed in Brimtail. Start again there.");
  const { server, access } = configFiles(x);
  const said: string[] = [];
  const other = sameFolder(x.chat_folder, x.project_folder) ? null : x.project_folder;
  const next: [string, string][] = [];
  if (x.agent === "claude") {
    const mcp = readJson(server);
    mcp.mcpServers = { ...mcp.mcpServers, [x.server]: { type: "stdio", command: x.node ?? "node", args: [x.shim, "--token-file", x.key_file], env: { BRIMTAIL_DATA_DIR: x.data_dir } } };
    next.push([server, jsonText(mcp)]);
    const set = readJson(access!);
    set.enabledMcpjsonServers = [...new Set([...list(set.enabledMcpjsonServers), x.server])];
    const hooks = list2(set.hooks?.PreToolUse).filter((h) => !isGuard(h, x));
    if (other && x.guard) hooks.push({ matcher: "Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: guardCommand(x.guard, x.node), timeout: 15 }] });
    if (hooks.length || set.hooks?.PreToolUse) set.hooks = { ...set.hooks, PreToolUse: hooks };
    if (other) set.permissions = { ...set.permissions, additionalDirectories: [...new Set([...list(set.permissions?.additionalDirectories), other])] };
    next.push([access!, jsonText(set)]);
  } else {
    const q = JSON.stringify;
    const rest = withoutBlock(readText(server) ?? "", x.server);
    const [a, b] = marks(x.server);
    const roots = other && !/^\s*\[sandbox_workspace_write\]|^\s*sandbox_workspace_write[.\s]*=/m.test(rest);
    if (other && !roots) said.push(`Your Codex settings already have a [sandbox_workspace_write] part. Add this folder to its writable_roots yourself: ${other}`);
    const block = [a, `[mcp_servers.${x.server}]`, `command = ${q(x.node ?? "node")}`, `args = [${[x.shim, "--token-file", x.key_file].map((v) => q(v)).join(", ")}]`, `env = { BRIMTAIL_DATA_DIR = ${q(x.data_dir)} }`, ...(roots ? ["", "[sandbox_workspace_write]", `writable_roots = [${q(other)}]`] : []), b];
    next.push([server, `${rest.trim() ? `${rest.trim()}\n\n` : ""}${block.join("\n")}\n`]);
  }
  // Everything was read and worked out first: a broken file stops it before anything is written.
  const made = madeByUs(x);
  fs.mkdirSync(x.backup_dir, { recursive: true });
  fs.writeFileSync(path.join(x.backup_dir, "made.json"), jsonText(made), "utf8");
  for (const [file, text] of next) {
    const had = readText(file);
    if (had === text) continue;
    if (had !== null) fs.copyFileSync(file, path.join(x.backup_dir, `${Date.now()}-${path.basename(file)}`));
    write(file, text);
    said.unshift(`Updated ${file}`);
  }
  return said;
}

/** `node main.mjs --connect <file>`: the command the user sees and runs. */
export function connectCommand(file: string) {
  try {
    const x = JSON.parse(fs.readFileSync(file, "utf8")) as Setup;
    for (const line of applySetup(x)) console.log(line);
    console.log(`Done. Open ${x.agent === "claude" ? "Claude" : "Codex"} again, open this chat and say: Brimtail check`);
    return 0;
  } catch (e: any) {
    console.error(e?.code === "ENOENT" ? "This connection was removed in Brimtail. Start again there." : String(e?.message ?? e));
    return 1;
  }
}

const readSetup = (s: Studio, link: Link): Setup | null => {
  try {
    return JSON.parse(fs.readFileSync(setupFile(s, link), "utf8"));
  } catch {
    return null;
  }
};

/** The chat's folder already has a working Brimtail connection to this very project (made in Projects). */
function existing(s: Studio, link: Link): string | null {
  const text = readText(configFiles({ agent: link.source, chat_folder: link.folder }).server) ?? "";
  const keys: string[] = [...(text.match(/bts_[\w-]{20,}/g) ?? [])];
  for (const m of text.matchAll(/"--token-file",\s*("(?:[^"\\]|\\.)*")/g))
    try {
      keys.push(fs.readFileSync(JSON.parse(m[1]!), "utf8").trim());
    } catch {}
  for (const k of keys) {
    const ses = s.db.get<{ id: string }>("SELECT id FROM sessions WHERE token_hash = ? AND project_id = ? AND agent_id = ? AND status = 'authorized' AND managed = 0", hashToken(k), link.project_id, link.source);
    if (ses) return ses.id;
  }
  return null;
}

const quote = (p: string) => `"${p.replace(/[`$"]/g, "`$&")}"`;
const commandFor = (s: Studio, link: Link) => `${nodeCommand() === "node" ? "node" : `& ${quote(nodeCommand())}`} --no-warnings ${quote(process.env.BRIMTAIL_CORE_MAIN ?? path.resolve(process.argv[1] ?? "main.mjs"))} --connect ${quote(setupFile(s, link))}`;

/** Step 1: the project's private key for this chat, and the command that puts it in place. */
export function prepare(s: Studio, link: Link) {
  const project = getProject(s, link.project_id);
  if (!project.root_path) throw invalid("Give this project a folder first (Projects, Folder)");
  if (!link.folder || !fs.existsSync(link.folder)) throw invalid("The folder this chat works in is no longer there, so it can't be connected");
  const now = link.session_id ? getSession(s, link.session_id) : null;
  if (now?.status === "authorized" && (!readSetup(s, link) || fs.existsSync(keyFile(s, link)))) return connection(s, link);
  if (now?.status === "authorized") revokeSession(s, now.id); // its key file is gone
  const have = existing(s, link);
  if (have) {
    s.db.run("UPDATE chat_links SET session_id = ? WHERE id = ?", have, link.id);
    return connection(s, { ...link, session_id: have });
  }
  const { session, token } = authorizeSession(s, { project_id: project.id, agent_id: link.source, label: `Connected chat: ${link.name}`.slice(0, 100), workspace: link.folder });
  fs.mkdirSync(dirOf(s), { recursive: true });
  fs.writeFileSync(keyFile(s, link), token, { encoding: "utf8", mode: 0o600 });
  const slug = project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "project";
  const setup: Setup = {
    agent: link.source, chat_folder: path.resolve(link.folder), project_folder: path.resolve(project.root_path),
    server: `brimtail-${slug}-${createHash("sha256").update(link.id).digest("hex").slice(0, 4)}`,
    shim: mcpShimPath(), ...(nodeCommand() === "node" ? {} : { node: nodeCommand() }), key_file: keyFile(s, link), data_dir: s.dataDir, backup_dir: path.join(dirOf(s), `${link.id}-backup`),
  };
  fs.writeFileSync(setupFile(s, link), jsonText(setup), "utf8");
  s.db.run("UPDATE chat_links SET session_id = ? WHERE id = ?", session.id, link.id);
  s.log(USER, project.id, "chat.connect", { type: "chat", id: link.id }, { agent: link.source });
  s.emit({ topic: "projects", project_id: project.id });
  return connection(s, { ...link, session_id: session.id });
}

/** The guard's files, and its place in the setup (connections made before it existed get it too). */
function addGuard(s: Studio, link: Link): Setup | null {
  const x = readSetup(s, link);
  const f = chatFolders(s, link);
  if (!x || x.agent !== "claude" || !f) return x;
  const guard = { script: path.join(dirOf(s), "backup-guard.cjs"), conf: path.join(dirOf(s), `${link.id}.guard.json`) };
  const put = (file: string, text: string) => readText(file) !== text && fs.writeFileSync(file, text, "utf8");
  put(guard.script, BACKUP_GUARD);
  put(guard.conf, jsonText(f));
  if (!x.guard || x.project_folder !== path.resolve(f.work)) {
    x.guard = guard;
    fs.writeFileSync(setupFile(s, link), jsonText(x), "utf8");
  }
  return x;
}
/** Is the first folder guarded? Null: there's nothing to guard, or the app can't do it (Codex). */
function guarded(x: Setup | null) {
  if (!x?.guard) return null;
  try {
    return list2(readJson(configFiles(x).access!).hooks?.PreToolUse).some((h) => isGuard(h, x));
  } catch {
    return false;
  }
}

/** none → ready (the command can be run) → waiting (it ran, the chat hasn't called yet) → connected. */
export function connection(s: Studio, link: Link) {
  const ses = link.session_id ? s.db.get<any>("SELECT status, connected_at, last_activity_at FROM sessions WHERE id = ?", link.session_id) : null;
  const setup = addGuard(s, link);
  const base = { app: link.source, folder: link.folder, project_folder: getProject(s, link.project_id).root_path, last_activity_at: ses?.last_activity_at ?? null, backup_guarded: guarded(setup) };
  if (ses?.status !== "authorized") return { ...base, state: "none" as const, command: null };
  const written = !setup || (readText(configFiles(setup).server) ?? "").includes(setup.server);
  return { ...base, state: ses.connected_at && written ? ("connected" as const) : written ? ("waiting" as const) : ("ready" as const), command: setup ? commandFor(s, link) : null };
}

/** Takes the connection away again: Brimtail's lines in the chat folder's settings, the key and the session. */
export function disconnect(s: Studio, link: Link) {
  const x = readSetup(s, link);
  if (x) {
    const { server, access } = configFiles(x);
    try {
      const made = new Set(madeByUs(x));
      // What Brimtail made and nothing else is in goes away again, with the folder it made for it.
      const put = (file: string, text: string, empty: boolean) => {
        if (!empty || !made.has(file)) return write(file, text);
        fs.rmSync(file);
        try {
          if (path.dirname(file) !== path.resolve(x.chat_folder)) fs.rmdirSync(path.dirname(file)); // only when it's empty
        } catch {}
      };
      const drop = (o: any, k: string) => {
        if (o?.[k] && !Object.keys(o[k]).length) delete o[k];
      };
      if (x.agent === "claude") {
        const mcp = readJson(server);
        if (mcp.mcpServers?.[x.server]) {
          delete mcp.mcpServers[x.server];
          put(server, jsonText(mcp), Object.keys(mcp).length === 1 && !Object.keys(mcp.mcpServers).length);
        }
        const set = readJson(access!);
        const hooks = list2(set.hooks?.PreToolUse);
        if (list(set.enabledMcpjsonServers).includes(x.server) || hooks.some((h) => isGuard(h, x))) {
          set.enabledMcpjsonServers = list(set.enabledMcpjsonServers).filter((n) => n !== x.server);
          if (set.permissions?.additionalDirectories) set.permissions.additionalDirectories = list(set.permissions.additionalDirectories).filter((d) => d !== x.project_folder);
          if (set.hooks?.PreToolUse) set.hooks.PreToolUse = hooks.filter((h) => !isGuard(h, x));
          drop(set.permissions, "additionalDirectories");
          drop(set.hooks, "PreToolUse");
          for (const k of ["enabledMcpjsonServers", "permissions", "hooks"]) drop(set, k);
          put(access!, jsonText(set), !Object.keys(set).length);
        }
      } else if (readText(server)?.includes(marks(x.server)[0])) {
        const rest = withoutBlock(readText(server)!, x.server).trim();
        put(server, rest + "\n", !rest);
      }
    } catch (e) {
      console.error("[core] couldn't clean up a chat's settings:", e); // the key below stops working either way
    }
    // Connected in Projects instead: that connection isn't this chat's to take away.
    if (link.session_id) revokeSession(s, link.session_id);
    fs.rmSync(setupFile(s, link), { force: true });
    fs.rmSync(keyFile(s, link), { force: true });
    fs.rmSync(path.join(dirOf(s), `${link.id}.guard.json`), { force: true });
    fs.rmSync(path.join(x.backup_dir, "made.json"), { force: true });
  }
  s.db.run("UPDATE chat_links SET session_id = NULL WHERE id = ?", link.id);
  s.emit({ topic: "projects", project_id: link.project_id });
}

export const connectAdmin: Record<string, (s: Studio, p: any) => unknown> = {
  "links.connect": (s, { project_id: p, id }) => prepare(s, getLink(s, p, id)),
  "links.connection": (s, { project_id: p, id }) => connection(s, getLink(s, p, id)),
  /** "Run it for me": exactly the command that's shown. */
  "links.run_command": async (s, { project_id: p, id }) => {
    const link = getLink(s, p, id);
    const c = connection(s, link);
    if (!c.command) throw invalid("Make the connection first");
    const out = await new Promise<{ ok: boolean; output: string }>((resolve) =>
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", c.command!], { cwd: s.dataDir, windowsHide: true, timeout: 60_000 }, (e, stdout, stderr) =>
        resolve({ ok: !e, output: `${stdout}${stderr}`.trim().slice(0, 4000) || (e ? String(e.message) : "") }),
      ),
    );
    if (!out.ok) throw conflict(out.output || "The command didn't work");
    return { ...connection(s, getLink(s, p, id)), output: out.output };
  },
  "links.disconnect": (s, { project_id: p, id }) => {
    const link = getLink(s, p, id);
    disconnect(s, link);
    return connection(s, getLink(s, p, id));
  },
};
