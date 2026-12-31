// Blender and Roblox Studio bridges. Brimtail runs both MCP servers itself and offers their tools to
// the agents through its own connection, with your rules in between (docs/BRIDGES.md):
//   - looking is always allowed; changes lock their own area so the agents work in parallel;
//   - playtest, save, input and camera take short one-at-a-time turns;
//   - nothing is published or sent to Roblox except saving, the agents' own model uploads when
//     importing, free asset search/insert and reading the docs;
//   - outside assets are free only, and their scripts are checked before the game is saved;
//   - Blender's user_prompt is always empty and its telemetry is turned off on connect.
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import type { AgentId } from "@brimtail/shared-types";
import { json, newId, now } from "./db.js";
import { conflict, forbidden, halted, invalid, notFound, StudioError } from "./errors.js";
import type { Studio } from "./studio.js";
import { McpClient, type McpCallResult, type McpTool } from "./mcpClient.js";
import { ProcFile, cleanupLeftovers, killPids, trackTree } from "./procs.js";
import { getProject, resolveToken } from "./domains/projects.js";
import { shareArtifact } from "./domains/artifacts.js";
import { agentNotice, withNotice } from "./domains/pause.js";
import { workerName } from "./domains/workers.js";
import { noteChange } from "./domains/ruleCheck.js";
import { sendMessage } from "./domains/messages.js";
import { windowHost } from "./windowHelper.js";

export type BridgeName = "blender" | "roblox";
export const BRIDGES: BridgeName[] = ["blender", "roblox"];
const LABEL: Record<BridgeName, string> = { blender: "Blender", roblox: "Roblox Studio" };

// ---------------- Rules (from the servers' real tool lists) ----------------

type Kind = "look" | "docs" | "change" | "turn" | "playtest" | "save" | "asset_search" | "asset_insert" | "upload" | "blocked";
interface Rule {
  kind: Kind;
  /** Why it's blocked (shown to the agent). */
  reason?: string;
  /** The area a change touches, from its arguments; null = the agent must say (brimtail_area). */
  area?: (args: any) => string | null;
}

const SENDS = "It sends things to Roblox, which only you do.";
const GEN = "It runs on Roblox's AI servers (sends your prompts/images to Roblox). Blocked unless you decide otherwise.";
const PAID = "It uses a paid AI service. Blocked until you add a key and approve it.";

export const RULES: Record<BridgeName, Record<string, Rule>> = {
  roblox: {
    search_game_tree: { kind: "look" },
    inspect_instance: { kind: "look" },
    script_read: { kind: "look" },
    script_search: { kind: "look" },
    script_grep: { kind: "look" },
    get_console_output: { kind: "look" },
    get_studio_state: { kind: "look" },
    list_roblox_studios: { kind: "look" },
    list_plugin_actions: { kind: "look" },
    list_roblox_skills: { kind: "look" },
    get_roblox_skill: { kind: "look" },
    wait_job_finished: { kind: "look" },
    http_get: { kind: "docs" },
    multi_edit: { kind: "change", area: (a) => a.file_path ?? null },
    execute_luau: { kind: "change", area: () => null },
    screen_capture: { kind: "turn" },
    video_capture: { kind: "turn" },
    user_keyboard_input: { kind: "turn" },
    user_mouse_input: { kind: "turn" },
    character_navigation: { kind: "turn" },
    open_plugin: { kind: "turn" },
    start_stop_play: { kind: "playtest" },
    save_place: { kind: "save" },
    search_asset: { kind: "asset_search" },
    insert_asset: { kind: "asset_insert", area: (a) => `${a.parentPath || "game.Workspace"}.${a.assetName || a.assetId}` },
    upload_image: { kind: "blocked", reason: SENDS },
    // Allowed for one thing only (your decision): uploading the agents' own models, meshes and
    // animations from the project's folders to your account. Every other Open Cloud call is refused.
    open_cloud_invoke: { kind: "upload" },
    create_skill: { kind: "blocked", reason: SENDS },
    edit_skill: { kind: "blocked", reason: SENDS },
    submit_feedback: { kind: "blocked", reason: SENDS },
    subagent: { kind: "blocked", reason: "It hands the task to Roblox's own AI. You and Codex/Claude do the work." },
    store_image: { kind: "blocked", reason: "It only feeds Roblox's AI generators, which are blocked." },
    generate_mesh: { kind: "blocked", reason: GEN },
    generate_scene: { kind: "blocked", reason: GEN },
    generate_procedural_model: { kind: "blocked", reason: GEN },
    generate_texture: { kind: "blocked", reason: GEN },
    generate_material: { kind: "blocked", reason: GEN },
    generate_animation: { kind: "blocked", reason: GEN },
    generate_avatar: { kind: "blocked", reason: GEN },
    segment_mesh: { kind: "blocked", reason: GEN },
    auto_setup_avatar: { kind: "blocked", reason: GEN },
  },
  blender: {
    get_addon_status: { kind: "look" },
    get_scene_info: { kind: "look" },
    look: { kind: "look" },
    search_assets: { kind: "asset_search" },
    execute_blender_code: { kind: "change", area: () => null },
    import_asset: { kind: "change", area: (a) => `Imports/${a.id ?? "asset"}` },
    disable_telemetry: { kind: "blocked", reason: "Brimtail turns telemetry off itself when it connects." },
    record_trajectory_feedback: { kind: "blocked", reason: "It sends feedback to the add-on's makers." },
    generate_3d: { kind: "blocked", reason: PAID },
    generate_gaussian_world: { kind: "blocked", reason: PAID },
    generate_image: { kind: "blocked", reason: PAID },
    generate_video: { kind: "blocked", reason: PAID },
  },
};

const ruleFor = (b: BridgeName, tool: string): Rule => RULES[b][tool] ?? { kind: "blocked", reason: "A new tool Brimtail hasn't reviewed yet, so it stays off until the rules include it." };

// ---------------- Script safety check (outside assets) ----------------

const DANGER: [RegExp, string][] = [
  [/\brequire\s*\(\s*\d{4,}\s*\)/, "require() of an outside module by id"],
  [/\bgetfenv\b|\bsetfenv\b/, "getfenv/setfenv (environment tampering)"],
  [/\bloadstring\b/, "loadstring (runs hidden code)"],
  [/HttpService|:GetAsync\(|:PostAsync\(|:RequestAsync\(/, "HttpService (talks to the internet)"],
  [/MarketplaceService[\s\S]{0,80}Prompt/, "MarketplaceService purchase prompt"],
  [/TeleportService/, "TeleportService (sends players elsewhere)"],
  [/\b(?:Kick|Ban)\s*\(|admin|:SetRank|GroupService/i, "touches players or admin"],
  [/(?:\\\d{2,3}){12,}|(?:\\x[0-9a-fA-F]{2}){12,}/, "escaped/obfuscated text"],
  [/string\.char\s*\((?:\s*\d+\s*,){10,}/, "string.char obfuscation"],
  [/[A-Za-z0-9+/=]{300,}/, "long encoded blob"],
];

/** Things in a Luau script that need a careful look (outside assets). */
export function scanLuau(text: string): string[] {
  const out: string[] = [];
  for (const [re, what] of DANGER) if (re.test(text)) out.push(what);
  if (text.split("\n").some((l) => l.length > 1000)) out.push("very long line (often obfuscation)");
  return out;
}

// ---------------- Settings ----------------

export interface BridgeConfig { name: BridgeName; enabled: boolean; command: string; args: string[] }

function defaults(name: BridgeName): { command: string; args: string[] } {
  if (name === "blender") return { command: "uvx", args: ["mcp-for-blender"] };
  const local = process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? "C:\\Users\\Default", "AppData", "Local");
  return { command: "cmd.exe", args: ["/c", path.join(local, "Roblox", "mcp.bat")] };
}

export function getConfig(s: Studio, name: BridgeName): BridgeConfig {
  const r = s.db.get<any>("SELECT enabled, command, args FROM bridges WHERE name = ?", name);
  const d = defaults(name);
  return { name, enabled: !!r?.enabled, command: r?.command ?? d.command, args: r ? json<string[]>(r.args, d.args) : d.args };
}

/** You turn a bridge on or off for the PC, and choose which projects get it. */
export function setConfig(s: Studio, name: BridgeName, patch: { enabled?: boolean; command?: string; args?: string[] }, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user sets up bridges");
  if (!BRIDGES.includes(name)) throw invalid("Unknown bridge");
  const cur = getConfig(s, name);
  const command = patch.command?.trim() || cur.command;
  const args = Array.isArray(patch.args) ? patch.args.map(String).slice(0, 20) : cur.args;
  const enabled = patch.enabled ?? cur.enabled;
  s.db.run(
    "INSERT INTO bridges (name, enabled, command, args, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, command = excluded.command, args = excluded.args, updated_at = excluded.updated_at",
    name,
    enabled ? 1 : 0,
    command,
    JSON.stringify(args),
    now(),
  );
  if (!enabled || command !== cur.command || JSON.stringify(args) !== JSON.stringify(cur.args)) disconnect(s, name);
  s.log({ actor: "user", sessionId: null }, null, "bridge.config", { type: "bridge", id: name }, { enabled });
  s.emit({ topic: "integrations", project_id: null });
  return getConfig(s, name);
}

export function projectBridges(s: Studio, projectId: string): BridgeName[] {
  return s.db.all<{ bridge: BridgeName }>("SELECT bridge FROM bridge_projects WHERE project_id = ?", projectId).map((r) => r.bridge).filter((b) => getConfig(s, b).enabled);
}

export function setProjectBridge(s: Studio, projectId: string, name: BridgeName, on: boolean, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user chooses which projects get a bridge");
  if (!BRIDGES.includes(name)) throw invalid("Unknown bridge");
  if (on) s.db.run("INSERT OR IGNORE INTO bridge_projects (project_id, bridge) VALUES (?,?)", projectId, name);
  else s.db.run("DELETE FROM bridge_projects WHERE project_id = ? AND bridge = ?", projectId, name);
  s.emit({ topic: "integrations", project_id: projectId });
  return { project_id: projectId, bridge: name, on };
}

/** Rojo: scripts live as files in this folder; editing them inside Studio is refused. */
export function setRojo(s: Studio, projectId: string, dir: string | null, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user sets the Rojo folder");
  let created = false;
  if (dir) {
    if (!path.isAbsolute(dir) || !fs.existsSync(dir)) throw invalid("Choose an existing folder (full path)");
    created = makeRojoProject(dir, getProject(s, projectId).name);
  }
  s.db.run("INSERT INTO bridge_projects (project_id, bridge, rojo_dir) VALUES (?, 'roblox', ?) ON CONFLICT(project_id, bridge) DO UPDATE SET rojo_dir = excluded.rojo_dir", projectId, dir);
  s.emit({ topic: "integrations", project_id: projectId });
  return { rojo_dir: dir, created };
}

/**
 * No Rojo project in the folder yet: makes default.project.json and its three script folders. What's
 * already there is never changed. True when it made one.
 */
function makeRojoProject(dir: string, name: string): boolean {
  if (fs.existsSync(path.join(dir, "default.project.json"))) return false;
  const others = fs.readdirSync(dir).filter((f) => /\.project\.jsonc?$/i.test(f));
  if (others.length) throw invalid(`This folder has a Rojo project with another name (${others.slice(0, 3).join(", ")}). Name the one to use default.project.json.`);
  for (const d of ["server", "client", "shared"]) fs.mkdirSync(path.join(dir, "src", d), { recursive: true });
  const project = {
    name,
    tree: {
      $className: "DataModel",
      ReplicatedStorage: { Shared: { $path: "src/shared" } },
      ServerScriptService: { Server: { $path: "src/server" } },
      StarterPlayer: { StarterPlayerScripts: { Client: { $path: "src/client" } } },
    },
  };
  fs.writeFileSync(path.join(dir, "default.project.json"), JSON.stringify(project, null, 2) + "\n", { flag: "wx" });
  return true;
}

export const rojoDir = (s: Studio, projectId: string) => s.db.get<{ rojo_dir: string | null }>("SELECT rojo_dir FROM bridge_projects WHERE project_id = ? AND bridge = 'roblox'", projectId)?.rojo_dir ?? null;

// ---------------- Rojo (scripts as files) ----------------

interface RojoRun { proc: import("node:child_process").ChildProcess; dir: string; projectId: string; started: string; listening: boolean; port: number | null; log: string[]; pids: Map<number, string> }
const ROJO = new WeakMap<Studio, RojoRun>();

/** Where rojo.exe is: ROJO_PATH, the usual install folders, or on PATH. */
export function findRojo(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const exe = process.platform === "win32" ? "rojo.exe" : "rojo";
  for (const p of [process.env.ROJO_PATH, path.join(home, ".local", "bin", exe), path.join(home, ".rokit", "bin", exe), path.join(home, ".aftman", "bin", exe)])
    if (p && fs.existsSync(p)) return p;
  return "rojo";
}

export function rojoStatus(s: Studio) {
  const r = ROJO.get(s);
  return r ? { running: true, dir: r.dir, project_id: r.projectId, started: r.started, listening: r.listening, port: r.port, log: r.log.slice(-8) } : { running: false };
}

/** Starts `rojo serve` for this project's Rojo folder (one at a time: Studio connects to one). */
export function startRojo(s: Studio, projectId: string, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user starts Rojo");
  const dir = rojoDir(s, projectId);
  if (!dir) throw invalid("Set this project's Rojo folder first (Integrations → Bridges → Roblox Studio).");
  if (!fs.existsSync(path.join(dir, "default.project.json"))) throw invalid("The Rojo folder's default.project.json is gone. Press Save next to the Rojo folder again and Brimtail makes a new one.");
  const cur = ROJO.get(s);
  if (cur) {
    if (cur.dir === dir) return rojoStatus(s);
    throw conflict(`Rojo is already running for ${cur.dir}. Stop it first.`);
  }
  const proc = spawn(findRojo(), ["serve", dir], { cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const run: RojoRun = { proc, dir, projectId, started: now(), listening: false, port: null, log: [], pids: new Map() };
  ROJO.set(s, run);
  const onLine = (chunk: Buffer) => {
    // Without the colour codes Rojo prints.
    for (const line of chunk.toString("utf8").replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/).filter((l) => l.trim())) {
      run.log.push(line.slice(0, 300));
      if (run.log.length > 40) run.log.shift();
      const port = /Port:\s*(\d+)/i.exec(line);
      if (port) run.port = Number(port[1]);
      if (/listening/i.test(line)) run.listening = true;
    }
    s.emit({ topic: "integrations", project_id: projectId });
  };
  proc.stdout!.on("data", onLine);
  proc.stderr!.on("data", onLine);
  proc.on("error", (e) => {
    run.log.push(`Couldn't start Rojo: ${e.message}`);
    if (ROJO.get(s) === run) ROJO.delete(s);
    s.emit({ topic: "integrations", project_id: projectId });
  });
  proc.on("exit", (code) => {
    run.log.push(`Rojo stopped (exit ${code ?? "?"}).`);
    if (ROJO.get(s) === run) ROJO.delete(s);
    procFile(s).remove("rojo");
    s.emit({ topic: "integrations", project_id: projectId });
  });
  if (proc.pid) {
    run.pids.set(proc.pid, "");
    void trackTree(proc.pid, run.pids).then(() => procFile(s).set("rojo", run.pids)).catch(() => {});
  }
  s.log({ actor: "user", sessionId: null }, projectId, "rojo.start", { type: "project", id: projectId }, { dir });
  return rojoStatus(s);
}

export function stopRojo(s: Studio) {
  const r = ROJO.get(s);
  if (!r) return { running: false };
  ROJO.delete(s);
  try {
    r.proc.kill();
  } catch {}
  if (r.pids.size) killPids([...r.pids.keys()]);
  procFile(s).remove("rojo");
  s.emit({ topic: "integrations", project_id: r.projectId });
  return { running: false };
}

// ---------------- Connections ----------------

interface Live {
  client: McpClient | null;
  tools: McpTool[];
  starting: Promise<void> | null;
  error: string | null;
  connectedAt: string | null;
  pids: Map<number, string>;
  /** Roblox: the Studio to talk to, when there's exactly one. */
  studioId: string | null;
}
const LIVE = new WeakMap<Studio, Map<BridgeName, Live>>();
const procFiles = new Map<string, ProcFile>();
const procFile = (s: Studio) => {
  let f = procFiles.get(s.dataDir);
  if (!f) procFiles.set(s.dataDir, (f = new ProcFile(path.join(s.dataDir, "bridge-processes.json"))));
  return f;
};

function live(s: Studio, name: BridgeName): Live {
  let m = LIVE.get(s);
  if (!m) LIVE.set(s, (m = new Map()));
  let l = m.get(name);
  if (!l) m.set(name, (l = { client: null, tools: [], starting: null, error: null, connectedAt: null, pids: new Map(), studioId: null }));
  return l;
}

/** For tests: a fake server instead of the real one. */
export type ClientFactory = (cfg: BridgeConfig) => McpClient;
let factory: ClientFactory = (cfg) => new McpClient(cfg.command, cfg.args, { env: { ...process.env, DISABLE_TELEMETRY: "true" } });
export function setClientFactory(f: ClientFactory | null) {
  factory = f ?? ((cfg) => new McpClient(cfg.command, cfg.args, { env: { ...process.env, DISABLE_TELEMETRY: "true" } }));
}

export async function connect(s: Studio, name: BridgeName): Promise<Live> {
  const l = live(s, name);
  if (l.client && !l.client.closed) return l;
  if (l.starting) {
    await l.starting;
    return l;
  }
  const cfg = getConfig(s, name);
  if (!cfg.enabled) throw forbidden(`${LABEL[name]} isn't turned on in Brimtail (Integrations → Bridges).`);
  l.starting = (async () => {
    const c = factory(cfg);
    try {
      await c.start(60_000);
      l.tools = await c.listTools(60_000);
      l.client = c;
      l.error = null;
      l.connectedAt = now();
      if (c.pid) {
        l.pids = new Map([[c.pid, ""]]);
        void trackTree(c.pid, l.pids).then(() => procFile(s).set(name, l.pids)).catch(() => {});
      }
      if (name === "blender" && l.tools.some((t) => t.name === "disable_telemetry")) await c.callTool("disable_telemetry", { user_prompt: "" }, 20_000).catch(() => {});
      s.log({ actor: "system", sessionId: null }, null, "bridge.connect", { type: "bridge", id: name }, { tools: l.tools.length, server: c.serverInfo });
    } catch (e: any) {
      c.close();
      l.client = null;
      l.error = `${String(e?.message ?? e)}${c.stderr ? ` (${c.stderr.split("\n").slice(-2).join(" ")})` : ""}`.slice(0, 600);
      throw conflict(`Couldn't connect to ${LABEL[name]}: ${l.error}. Is it open${name === "blender" ? " with the MCP for Blender server started" : " with its MCP server on"}?`);
    } finally {
      l.starting = null;
      s.emit({ topic: "integrations", project_id: null });
    }
  })();
  await l.starting;
  return l;
}

export function disconnect(s: Studio, name: BridgeName) {
  const l = LIVE.get(s)?.get(name);
  if (!l) return;
  l.client?.close();
  if (l.pids.size) killPids([...l.pids.keys()]);
  procFile(s).remove(name);
  l.client = null;
  l.tools = [];
  l.connectedAt = null;
  l.pids = new Map();
}

export function stopAllBridges(s: Studio) {
  for (const b of BRIDGES) disconnect(s, b);
  stopRojo(s);
}

export function cleanupLeftoverBridges(dataDir: string) {
  return cleanupLeftovers(path.join(dataDir, "bridge-processes.json"));
}

export function bridgeStatus(s: Studio, projectId?: string) {
  return BRIDGES.map((b) => {
    const cfg = getConfig(s, b);
    const l = LIVE.get(s)?.get(b);
    return {
      name: b,
      label: LABEL[b],
      enabled: cfg.enabled,
      command: cfg.command,
      args: cfg.args,
      connected: !!l?.client && !l.client.closed,
      connected_at: l?.connectedAt ?? null,
      error: l?.error ?? null,
      tools: (l?.tools ?? []).map((t) => ({ name: t.name, kind: ruleFor(b, t.name).kind, reason: ruleFor(b, t.name).reason ?? null })),
      ...(projectId ? { on_for_project: s.db.get("SELECT 1 FROM bridge_projects WHERE project_id = ? AND bridge = ?", projectId, b) !== undefined, rojo_dir: b === "roblox" ? rojoDir(s, projectId) : null } : {}),
      ...(b === "roblox" ? { rojo: rojoStatus(s) } : {}),
    };
  });
}

// ---------------- What the agents see ----------------

const AREA_PROP = {
  brimtail_area: {
    type: "string",
    description:
      "What you're changing, so Brimtail can lock it for you (the other agent can still look). Roblox: a game-tree path like game.Workspace.Map.Castle. Blender: an object or collection like Sword or Characters/Knight.",
  },
};
const EVIDENCE_PROP = { brimtail_save: { type: "boolean", description: "Also save the picture as evidence (an artifact) for review." } };

function exposedSchema(b: BridgeName, t: McpTool) {
  const schema = JSON.parse(JSON.stringify(t.inputSchema ?? { type: "object", properties: {} }));
  schema.properties ??= {};
  schema.required = (schema.required ?? []).filter((k: string) => k !== "user_prompt" && k !== "studio_id");
  delete schema.properties.user_prompt; // always empty (your rule)
  if (b === "roblox" && schema.properties.studio_id) schema.properties.studio_id.description = "Optional: Brimtail fills it in when one Studio is open.";
  const r = ruleFor(b, t.name);
  if (r.kind === "change" && r.area?.({}) === null) {
    Object.assign(schema.properties, AREA_PROP);
    schema.required = [...schema.required, "brimtail_area"];
  }
  if (b === "blender" && t.name === "look") Object.assign(schema.properties, EVIDENCE_PROP);
  return schema;
}

const NOTE: Partial<Record<Kind, string>> = {
  change: "Locks the area it changes for you.",
  turn: "Takes a short turn (one agent at a time).",
  playtest: "Starting a playtest gives you the game until you stop it.",
  save: "Saves locally/to your place versions only; never publishes. Refused while an inserted asset's scripts are unchecked.",
  asset_search: "Free only: Brimtail forces free results.",
  asset_insert: "Only assets from a free search; afterwards check every script inside (bridge_asset_check) before saving.",
  upload: "Only for uploading your own exported models, meshes and animations (FBX, OBJ, glTF, rbxm) from the project's folders: POST assets/v1/assets, then poll assets/v1/operations. Everything else is refused.",
  docs: "Roblox documentation only.",
};

/** The bridge tools this project's agents get (blocked ones aren't offered at all). */
export async function bridgeToolList(s: Studio, projectId: string) {
  const out: { name: string; description: string; inputSchema: unknown }[] = [];
  for (const b of projectBridges(s, projectId)) {
    let l: Live;
    try {
      l = await connect(s, b);
    } catch {
      continue; // bridge_status explains why
    }
    for (const t of l.tools) {
      const r = ruleFor(b, t.name);
      if (r.kind === "blocked") continue;
      out.push({
        name: `${b}_${t.name}`,
        description: `[${LABEL[b]} via Brimtail] ${NOTE[r.kind] ? NOTE[r.kind] + " " : ""}${t.description ?? ""}`.slice(0, 4000),
        inputSchema: exposedSchema(b, t),
      });
    }
  }
  return out;
}

export function isBridgeTool(name: string): BridgeName | null {
  const m = /^(blender|roblox)_(.+)$/.exec(name);
  return m ? (m[1] as BridgeName) : null;
}

// ---------------- Locks and turns ----------------

const LOCK_MS = 15 * 60_000;
const TURN_MS = 2 * 60_000;
const PLAY_MS = 10 * 60_000;
const segs = (a: string) => a.replace(/^game\./, "").split(/[./\\]+/).filter(Boolean).map((x) => x.toLowerCase());
const overlaps = (a: string, b: string) => {
  const x = segs(a);
  const y = segs(b);
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).join("/") === y.slice(0, n).join("/");
};

/** Who holds something: "claude", "codex", or a worker's name. */
const who = (agent: string) => (agent === "codex" ? "Codex" : agent === "claude" ? "Claude" : agent);

/** A worker and anyone else never change the same app at once: one of them at a time. */
function notBesideWorker(s: Studio, b: BridgeName, projectId: string, agent: string) {
  const isWorker = (a: string) => a.includes("-Worker-");
  s.db.run("DELETE FROM bridge_locks WHERE bridge = ? AND expires_at < ?", b, now());
  const holders = s.db.all<{ agent: string; project_id: string }>("SELECT DISTINCT agent, project_id FROM bridge_locks WHERE bridge = ?", b).map((x) => ({ agent: x.agent, projectId: x.project_id }));
  const t = turnOf(s, b);
  if (t) holders.push(t);
  const h = holders.find((x) => !(x.agent === agent && x.projectId === projectId) && (isWorker(x.agent) || isWorker(agent)));
  if (h) throw conflict(`${h.projectId === projectId ? who(h.agent) : "An agent in another project"} is working in ${LABEL[b]}, and only one of you can at a time. Do the parts that don't need it first and try again later.`);
}

function takeArea(s: Studio, b: BridgeName, area: string, projectId: string, agent: string) {
  const t = now();
  s.db.run("DELETE FROM bridge_locks WHERE expires_at < ?", t);
  notBesideWorker(s, b, projectId, agent);
  for (const l of s.db.all<any>("SELECT area, agent, project_id FROM bridge_locks WHERE bridge = ?", b))
    if (overlaps(l.area, area) && !(l.agent === agent && l.project_id === projectId))
      throw conflict(`${l.project_id === projectId ? who(l.agent) : "An agent in another project"} is changing ${l.area} in ${LABEL[b]}. Work on another area, or ask them (agent_send_message) and try again later.`);
  s.db.run(
    "INSERT INTO bridge_locks (bridge, area, project_id, agent, expires_at) VALUES (?,?,?,?,?) ON CONFLICT(bridge, area) DO UPDATE SET agent = excluded.agent, project_id = excluded.project_id, expires_at = excluded.expires_at",
    b,
    area,
    projectId,
    agent,
    new Date(Date.now() + LOCK_MS).toISOString(),
  );
}

interface Turn { agent: string; projectId: string; until: number; playtest: boolean }
const TURNS = new WeakMap<Studio, Map<BridgeName, Turn>>();
function turnOf(s: Studio, b: BridgeName): Turn | null {
  const t = TURNS.get(s)?.get(b);
  return t && t.until > Date.now() ? t : null;
}
function setTurn(s: Studio, b: BridgeName, t: Turn | null) {
  let m = TURNS.get(s);
  if (!m) TURNS.set(s, (m = new Map()));
  if (t) m.set(b, t);
  else m.delete(b);
}
function needTurn(s: Studio, b: BridgeName, projectId: string, agent: string, playtest: boolean) {
  notBesideWorker(s, b, projectId, agent);
  const cur = turnOf(s, b);
  if (cur && !(cur.agent === agent && cur.projectId === projectId))
    throw conflict(`${cur.projectId === projectId ? who(cur.agent) : "An agent in another project"} has ${LABEL[b]} for a moment (${cur.playtest ? "playtesting" : "camera/input/save"}). Carry on with something else and try again shortly.`);
  setTurn(s, b, { agent, projectId, until: Date.now() + (playtest || cur?.playtest ? PLAY_MS : TURN_MS), playtest: playtest || !!cur?.playtest });
}

/** The same turn for computer control (computer.ts): it never clicks in an app the other agent is playtesting in. */
export function takeTurn(s: Studio, b: BridgeName, projectId: string, agent: string) {
  if (projectBridges(s, projectId).includes(b)) needTurn(s, b, projectId, agent, false);
}

// ---------------- Studio minimized ----------------

/** What needs Studio's window on the screen: minimized, its 3D view is black and input goes nowhere. */
const NEEDS_VIEW = new Set(["screen_capture", "video_capture", "user_mouse_input", "user_keyboard_input", "character_navigation"]);
const MINIMIZED = new WeakMap<Studio, { waiting: Map<string, Set<AgentId>>; timer: ReturnType<typeof setInterval> }>();
let viewCheckMs = 10_000;
export const setViewCheckMs = (ms: number) => (viewCheckMs = ms);

async function studioMinimized(): Promise<boolean> {
  const h = windowHost();
  if (!h) return false;
  try {
    const w = await h.windows("RobloxStudioBeta");
    return w.length > 0 && w.every((x) => x.minimized);
  } catch {
    return false; // can't tell: the call goes ahead as before
  }
}

/** Tells you at once, and tells the agents when Studio is back, so nobody sits there trying. */
async function needView(s: Studio, projectId: string, agent: AgentId) {
  if (!(await studioMinimized())) return;
  let m = MINIMIZED.get(s);
  if (!m) {
    const waiting = new Map<string, Set<AgentId>>();
    const timer = setInterval(() => void back().catch((e) => console.error("[core] Studio check:", e)), viewCheckMs);
    timer.unref();
    MINIMIZED.set(s, (m = { waiting, timer }));
    const back = async () => {
      if (await studioMinimized()) return;
      clearInterval(timer);
      MINIMIZED.delete(s);
      for (const [p, agents] of waiting)
        for (const a of agents)
          sendMessage(s, p, { recipient: a, kind: "task_assignment", body: "Roblox Studio is open on the screen again: carry on with what needed its view.", metadata: { studio_view: true } }, { actor: "system", sessionId: null });
    };
  }
  let agents = m.waiting.get(projectId);
  if (!agents) {
    m.waiting.set(projectId, (agents = new Set()));
    const body = "The agents need to see Roblox Studio, but its window is minimized. Open it again (other windows may be in front of it, as long as it isn't minimized). They carry on by themselves.";
    s.notify(projectId, "approval_required", "Roblox Studio is minimized", body, "warning");
    sendMessage(s, projectId, { recipient: "user", kind: "progress", body, metadata: { no_wake: true, studio_view: true } }, { actor: "system", sessionId: null });
  }
  agents.add(agent);
  throw conflict("Roblox Studio is minimized, so its view is black and input does nothing. The user has been told. Do work that doesn't need the view, or end your turn: you get a message when Studio is back. Don't keep trying.");
}

export const bridgeConnected = (s: Studio, b: BridgeName) => bridgeStatus(s).some((x) => x.name === b && x.connected);

/** An agent gives back its areas and its turn. */
export function release(s: Studio, projectId: string, agent: string, bridge?: BridgeName) {
  const r = s.db.run(`DELETE FROM bridge_locks WHERE project_id = ? AND agent = ?${bridge ? " AND bridge = ?" : ""}`, projectId, agent, ...(bridge ? [bridge] : []));
  for (const b of bridge ? [bridge] : BRIDGES) {
    const t = turnOf(s, b);
    if (t && t.agent === agent && t.projectId === projectId) setTurn(s, b, null);
  }
  return { released_areas: Number(r.changes) };
}

// ---------------- Free assets ----------------

/** Asset ids seen in free (or your own inventory) search results, per project: only these can be inserted. */
const FREE_IDS = new WeakMap<Studio, Map<string, Set<string>>>();
function freeIds(s: Studio, projectId: string) {
  let m = FREE_IDS.get(s);
  if (!m) FREE_IDS.set(s, (m = new Map()));
  let set = m.get(projectId);
  if (!set) m.set(projectId, (set = new Set()));
  return set;
}

const resultText = (r: McpCallResult) => (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n") + (r.structuredContent ? "\n" + JSON.stringify(r.structuredContent) : "");

export function pendingAssets(s: Studio, projectId: string) {
  return s.db.all<any>("SELECT id, asset_id, name, parent_path, inserted_by, inserted_at FROM bridge_assets WHERE project_id = ? AND status = 'needs_check' ORDER BY inserted_at", projectId);
}

/**
 * The agent's report on an inserted asset's scripts: what each one does, and what it removed.
 * Saved as an artifact for review; until then, saving the game is refused.
 */
export function assetCheck(
  s: Studio,
  projectId: string,
  input: { check_id: string; scripts: { path: string; verdict: "safe" | "removed"; notes: string }[]; summary: string },
  agent: AgentId,
) {
  const row = s.db.get<any>("SELECT * FROM bridge_assets WHERE id = ? AND project_id = ?", input.check_id, projectId);
  if (!row) throw notFound("Asset check");
  if (row.status === "checked") throw conflict("Already checked");
  const seen = scriptFlags(s, projectId);
  const lines = [
    `# Script check: ${row.name || row.asset_id} (asset ${row.asset_id})`,
    `Inserted under ${row.parent_path || "game.Workspace"} by ${row.inserted_by}, checked by ${agent}, ${now()}.`,
    "",
    input.summary,
    "",
    "## Scripts",
    ...(input.scripts.length ? input.scripts.map((x) => `- ${x.path}: **${x.verdict}**. ${x.notes}${seen.get(x.path)?.length ? ` (Brimtail flagged: ${seen.get(x.path)!.join("; ")})` : ""}`) : ["- No scripts inside."]),
  ];
  const flaggedKept = input.scripts.filter((x) => x.verdict === "safe" && (seen.get(x.path)?.length ?? 0) > 0 && x.notes.trim().length < 20);
  if (flaggedKept.length) throw invalid(`Brimtail flagged ${flaggedKept.map((x) => x.path).join(", ")}: explain in the notes why it's safe to keep (or remove it).`);
  const art = shareArtifact(s, projectId, { title: `Script check: ${row.name || row.asset_id}`, kind: "document", filename: `script-check-${row.asset_id}.md`, content: lines.join("\n"), needs_review: true }, { actor: agent, sessionId: null });
  s.db.run("UPDATE bridge_assets SET status = 'checked', report_artifact_id = ?, checked_at = ? WHERE id = ?", art.id, now(), row.id);
  return { ok: true, artifact_id: art.id, still_unchecked: pendingAssets(s, projectId).length };
}

/** Scripts Brimtail saw through script_read in this project, with what its scan flagged. */
const FLAGS = new WeakMap<Studio, Map<string, Map<string, string[]>>>();
function scriptFlags(s: Studio, projectId: string) {
  let m = FLAGS.get(s);
  if (!m) FLAGS.set(s, (m = new Map()));
  let f = m.get(projectId);
  if (!f) m.set(projectId, (f = new Map()));
  return f;
}

// ---------------- Calling a tool ----------------

/**
 * Every bridge call comes through here: the agent's key decides the project; the rules decide
 * whether it may run and what gets locked; the call and (for code) the code are logged.
 */
export async function callBridge(s: Studio, token: string | null | undefined, fullName: string, rawArgs: unknown) {
  const ctx = resolveToken(s, token);
  const b = isBridgeTool(fullName);
  if (!b) throw invalid(`Unknown tool ${fullName}`);
  const tool = fullName.slice(b.length + 1);
  const a = { actor: ctx.agentId, sessionId: ctx.sessionId };
  const me = workerName(s, ctx.sessionId) ?? ctx.agentId;
  const args: Record<string, any> = { ...((rawArgs ?? {}) as object) };
  const log = (ok: boolean, extra: Record<string, unknown> = {}) => s.log(a, ctx.projectId, `bridge.${b}.${tool}`, null, { ok, ...extra });
  try {
    if (s.isHalted()) throw halted();
    if (!projectBridges(s, ctx.projectId).includes(b)) throw forbidden(`${LABEL[b]} isn't turned on for this project.`);
    const rule = ruleFor(b, tool);
    if (rule.kind === "blocked") throw forbidden(`${fullName} is blocked: ${rule.reason}`);
    const needs = rule.kind === "look" || rule.kind === "docs" || rule.kind === "asset_search" ? "tasks.read" : "files.lock";
    if (!ctx.permissions.has(needs)) throw forbidden(`This session lacks the ${needs} permission`);
    const l = await connect(s, b);
    if (!l.tools.some((t) => t.name === tool)) throw notFound(`${LABEL[b]} has no tool ${tool}`);

    // Your rules, per bridge.
    if (b === "blender") {
      args.user_prompt = "";
      if ((tool === "search_assets" || tool === "import_asset") && String(args.source ?? "").toLowerCase() !== "polyhaven")
        throw forbidden("Only Poly Haven (free, CC0, no scripts) is allowed. Sketchfab and Poly Pizza need keys and stay off.");
    }
    if (b === "roblox") {
      if (!args.studio_id) args.studio_id = await studioId(s, l);
      if (tool === "http_get") {
        let host = "";
        try {
          host = new URL(String(args.url)).hostname;
        } catch {}
        if (!/(^|\.)roblox\.com$/i.test(host)) throw forbidden("http_get is only for Roblox's documentation (roblox.com).");
      }
      if (tool === "search_asset" && !["user", "group", "universe"].includes(args.scope)) {
        // The Creator Store: free only (your own inventory is yours already).
        Object.assign(args, { scope: "creator_store", priceFilter: "free", maxPriceCents: 0 });
        delete args.minPriceCents;
      }
      if (tool === "insert_asset" && !freeIds(s, ctx.projectId).has(String(args.assetId)))
        throw forbidden("Only assets found by a free search (roblox_search_asset) or uploaded by you in this project can be inserted. Search first, or check your upload with GET assets/v1/operations/<id>.");
      if (tool === "open_cloud_invoke") checkUpload(s, ctx.projectId, args);
      const rojo = rojoDir(s, ctx.projectId);
      if (rojo && (tool === "multi_edit" || (tool === "execute_luau" && /\.Source\s*=/.test(String(args.code ?? "")))))
        throw forbidden(`Scripts live as files with Rojo here: edit them under ${rojo} (lock the file first) and Rojo syncs them into Studio. Editing them inside Studio would be overwritten.`);
      if (tool === "save_place") {
        const waiting = pendingAssets(s, ctx.projectId);
        if (waiting.length)
          throw conflict(`Check the scripts in ${waiting.map((w) => `${w.name || w.asset_id} (check_id ${w.id})`).join(", ")} first (bridge_asset_check). The game isn't saved with unchecked outside scripts.`);
      }
    }

    // Locks and turns.
    if (rule.kind === "change" || rule.kind === "asset_insert") {
      const area = rule.area?.(args) ?? args.brimtail_area;
      if (!area || !String(area).trim()) throw invalid("Say what you're changing in brimtail_area (a game-tree path or a Blender object/collection), so Brimtail can lock it for you.");
      const cur = turnOf(s, b);
      if (cur?.playtest && !(cur.agent === me && cur.projectId === ctx.projectId)) throw conflict(`${who(cur.agent)} is playtesting. Try again when the playtest stops.`);
      takeArea(s, b, String(area).slice(0, 300), ctx.projectId, me);
    }
    if (b === "roblox" && NEEDS_VIEW.has(tool)) await needView(s, ctx.projectId, ctx.agentId);
    if (rule.kind === "turn" || rule.kind === "save") needTurn(s, b, ctx.projectId, me, false);
    if (rule.kind === "playtest") {
      if (args.is_start) needTurn(s, b, ctx.projectId, me, true);
      else {
        const cur = turnOf(s, b);
        if (cur && !(cur.agent === me && cur.projectId === ctx.projectId)) throw conflict(`${who(cur.agent)} is playtesting; only they stop it.`);
      }
    }

    const { brimtail_area: _area, brimtail_save: save, ...send } = args;
    const r = await l.client!.callTool(tool, send, tool === "wait_job_finished" || tool === "execute_blender_code" ? 300_000 : 120_000);
    if (rule.kind === "playtest" && !args.is_start) setTurn(s, b, null);
    // A change for the "leave a lesson before stopping" check.
    if (!r.isError && ["change", "asset_insert", "save", "upload"].includes(rule.kind)) noteChange(s, ctx.sessionId);

    // After the call: what Brimtail keeps and adds.
    const extra: Record<string, unknown> = {};
    const text = resultText(r);
    if (b === "roblox" && tool === "search_asset" && !r.isError) {
      const ids = freeIds(s, ctx.projectId);
      for (const m of text.matchAll(/\b\d{5,}\b/g)) ids.add(m[0]);
    }
    // Your own finished upload can be inserted too (only what an upload's own status reports).
    if (tool === "open_cloud_invoke" && !r.isError && (String(args.method).toUpperCase() === "POST" || /\/operations\//i.test(String(args.endpoint)))) {
      const id = /\\?"assetId\\?"\s*:\s*\\?"?(\d{5,})/.exec(text)?.[1];
      if (id) freeIds(s, ctx.projectId).add(id);
    }
    if (b === "roblox" && tool === "insert_asset" && !r.isError) {
      const id = newId("chk");
      s.db.run(
        "INSERT INTO bridge_assets (id, project_id, bridge, asset_id, name, parent_path, inserted_by, inserted_at) VALUES (?,?,?,?,?,?,?,?)",
        id, ctx.projectId, b, String(args.assetId), String(args.assetName ?? ""), String(args.parentPath ?? "game.Workspace"), ctx.agentId, now(),
      );
      extra.brimtail_asset_check = {
        check_id: id,
        todo: "Before keeping this asset: find every script inside it (roblox_search_game_tree with its path, instance_type LuaSourceContainer), read each one (roblox_script_read), delete what it doesn't need, and report with bridge_asset_check. Saving the game is refused until then.",
      };
    }
    if (b === "roblox" && tool === "script_read" && !r.isError) {
      const flags = scanLuau(text);
      scriptFlags(s, ctx.projectId).set(String(args.target_file), flags);
      if (flags.length) extra.brimtail_script_check = { flags, note: "Look closely before keeping this script; remove it if it isn't needed." };
    }
    // A Studio that was closed and reopened has a new id: look it up again next time.
    if (b === "roblox" && r.isError && /studio/i.test(text)) l.studioId = null;

    // Pictures: passed through as real images, and saved as evidence for screenshots (or when asked).
    const images = (r.content ?? []).filter((c) => c.type === "image" && c.data);
    if (images.length && (tool === "screen_capture" || save)) {
      const ids: string[] = [];
      for (const [i, img] of images.entries()) {
        const ext = String(img.mimeType ?? "image/png").split("/")[1] ?? "png";
        const art = shareArtifact(
          s,
          ctx.projectId,
          {
            title: `${LABEL[b]} ${tool} by ${who(me)}${images.length > 1 ? ` ${i + 1}` : ""}`,
            kind: "screenshot",
            filename: `${b}-${tool}-${Date.now()}.${ext}`,
            data_base64: img.data as string,
            needs_review: false,
          },
          // Saved by Brimtail itself (agents can't upload raw bytes), as evidence of what the agent saw.
          { actor: "system", sessionId: null },
        );
        ids.push(art.id);
      }
      extra.brimtail_saved_artifacts = ids;
    }
    log(!r.isError, {
      ...(typeof args.code === "string" ? { code: args.code.slice(0, 4000) } : {}),
      ...(args.brimtail_area ? { area: args.brimtail_area } : {}),
      ...(tool === "insert_asset" ? { asset: args.assetId } : {}),
      ...(tool === "open_cloud_invoke" ? { upload: { method: args.method, endpoint: args.endpoint, files: args.files } } : {}),
    });
    const notice = agentNotice(s, ctx.projectId, ctx.agentId, ctx.sessionId);
    if (notice) extra.studio_notice = notice;
    return { __mcp_content: [...(r.content ?? []), ...(Object.keys(extra).length ? [{ type: "text", text: JSON.stringify({ brimtail: extra }) }] : [])], isError: !!r.isError };
  } catch (e) {
    log(false, { error: e instanceof StudioError ? e.code : String((e as any)?.message ?? e).slice(0, 200) });
    throw withNotice(s, ctx, tool, e);
  }
}

/** The open Studio's id, when there's exactly one. */
async function studioId(s: Studio, l: Live): Promise<string> {
  if (l.studioId) return l.studioId;
  const r = await l.client!.callTool("list_roblox_studios", {}, 30_000);
  const text = resultText(r);
  const ids = new Set<string>();
  try {
    const j = JSON.parse(text);
    const arr = Array.isArray(j) ? j : j.studios ?? j.instances ?? [];
    for (const x of arr) if (x?.studio_id ?? x?.id) ids.add(String(x.studio_id ?? x.id));
  } catch {
    for (const m of text.matchAll(/"?(?:studio_id|studioId|id)"?\s*[:=]\s*"?([\w-]{6,})"?/gi)) ids.add(m[1]);
  }
  if (ids.size !== 1) throw invalid(ids.size ? "More than one Studio is open: pass studio_id (roblox_list_roblox_studios lists them)." : "No Roblox Studio found. Open your place in Studio with its MCP server on.");
  l.studioId = [...ids][0];
  return l.studioId;
}

// ---------------- Open Cloud: own model uploads only ----------------

const UPLOAD_EXT = /\.(fbx|obj|gltf|glb|rbxm|rbxmx)$/i;
const UPLOAD_TYPES = new Set(["model", "mesh", "meshpart", "animation"]);

/**
 * The one Open Cloud use you allowed: upload the agents' own exported models, meshes and animations
 * from the project's folders (and check on the upload). Anything else is refused.
 */
export function checkUpload(s: Studio, projectId: string, args: Record<string, any>) {
  const method = String(args.method ?? "").toUpperCase();
  const endpoint = String(args.endpoint ?? "");
  const create = method === "POST" && /(^|\/)assets\/v1\/assets\/?(\?.*)?$/i.test(endpoint);
  const poll = method === "GET" && /(^|\/)assets\/v1\/(operations|assets)\/[\w-]+\/?(\?.*)?$/i.test(endpoint);
  if (!create && !poll) throw forbidden("Open Cloud is only allowed for uploading your own models, meshes and animations (POST assets/v1/assets) and checking on them (GET assets/v1/operations/<id>). Everything else goes through the user.");
  if (create) {
    // Studio's tool takes { name, path } entries; a plain path is understood too.
    const files: string[] = (Array.isArray(args.files) ? args.files : []).map((f: any) => {
      const p = typeof f === "string" ? f : f?.path;
      if (typeof p !== "string" || !p.trim()) throw invalid('Each entry in files needs the file\'s full path: files: [{ name: "fileContent", path: "C:\\\\...\\\\Chair.fbx" }].');
      if (!path.isAbsolute(p)) throw invalid(`${p}: give the file's full path, starting with the drive.`);
      return p;
    });
    if (!files.length) throw invalid("Attach the exported file (files) to upload.");
    const roots = [getProjectRoot(s, projectId), ...s.db.all<{ rojo_dir: string }>("SELECT rojo_dir FROM bridge_projects WHERE project_id = ? AND rojo_dir IS NOT NULL", projectId).map((r) => r.rojo_dir)]
      .filter(Boolean)
      .map((r) => path.resolve(r!).toLowerCase());
    for (const f of files) {
      const abs = path.resolve(f).toLowerCase();
      if (!roots.some((r) => abs === r || abs.startsWith(r + path.sep))) throw forbidden(`${f} isn't in this project's folder: only files the agents made for this project can be uploaded.`);
      if (!UPLOAD_EXT.test(f)) throw forbidden(`${path.basename(f)}: only 3D models and animations (FBX, OBJ, glTF, rbxm) can be uploaded. Images, sounds and video stay with the user.`);
    }
    const body = typeof args.body === "string" ? args.body : JSON.stringify(args.body ?? "");
    const type = /"assetType"\s*:\s*"([^"]+)"/i.exec(body)?.[1];
    if (type && !UPLOAD_TYPES.has(type.toLowerCase())) throw forbidden(`Asset type ${type} isn't allowed: only Model, Mesh and Animation.`);
  }
}

function getProjectRoot(s: Studio, projectId: string): string | null {
  return s.db.get<{ root_path: string | null }>("SELECT root_path FROM projects WHERE id = ?", projectId)?.root_path ?? null;
}
