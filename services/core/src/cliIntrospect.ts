// What each agent really runs with, read from the CLIs themselves (never guessed):
//   - the model (and effort) a run actually used: Claude Code reports it in its stream-json "init"
//     event; Codex writes it to its own session log (~/.codex/sessions/.../rollout-…-<thread>.jsonl).
//   - what's installed: tools, plugins, skills and MCP servers, by NAME only (never settings,
//     arguments or environment values, which can hold secrets).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AgentId } from "@brimtail/shared-types";
import { json, now } from "./db.js";
import type { Studio } from "./studio.js";

export interface Detected {
  tools: string[];
  plugins: string[];
  skills: string[];
  mcp_servers: string[];
}

const uniq = (xs: unknown[]) => [...new Set(xs.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim()))].sort().slice(0, 300);
const names = (xs: unknown) => (Array.isArray(xs) ? xs.map((x) => (typeof x === "string" ? x : (x as any)?.name)) : []);

/** Claude Code's first stream-json event: {"type":"system","subtype":"init","model":…,"tools":[…],…}. */
export function parseClaudeInit(stream: string): { model: string | null; detected: Detected } | null {
  for (const l of stream.split(/\r?\n/)) {
    if (!l.startsWith("{")) continue;
    try {
      const e = JSON.parse(l);
      if (e.type === "system" && e.subtype === "init") {
        return {
          model: typeof e.model === "string" ? e.model : null,
          detected: { tools: uniq(names(e.tools)), plugins: uniq(names(e.plugins)), skills: uniq(names(e.skills)), mcp_servers: uniq(names(e.mcp_servers)) },
        };
      }
    } catch {}
  }
  return null;
}

export interface CodexTotals {
  /** Everything sent over the whole conversation so far (each step sends the conversation again). */
  input: number;
  /** The part of that which was re-read from the cache (much cheaper). */
  cached: number;
  output: number;
  /** How big the conversation is now: what the last step sent. */
  context: number;
}

/**
 * Finds Codex's session log for a thread (newest days first) and reads the model, effort, tool list
 * and token counts. Codex compresses logs after a while (.jsonl.zst): both kinds are read.
 */
export function readCodexRollout(threadId: string, home = os.homedir()): { model: string | null; effort: string | null; tools: string[]; usage?: CodexTotals } | null {
  if (!/^[\w-]{8,80}$/.test(threadId)) return null;
  const root = path.join(home, ".codex", "sessions");
  let file: string | null = null;
  try {
    const years = fs.readdirSync(root).sort().reverse().slice(0, 2);
    outer: for (const y of years)
      for (const m of fs.readdirSync(path.join(root, y)).sort().reverse().slice(0, 3))
        for (const d of fs.readdirSync(path.join(root, y, m)).sort().reverse()) {
          const hit = fs.readdirSync(path.join(root, y, m, d)).find((f) => f.endsWith(`${threadId}.jsonl`) || f.endsWith(`${threadId}.jsonl.zst`));
          if (hit) {
            file = path.join(root, y, m, d, hit);
            break outer;
          }
        }
  } catch {
    return null;
  }
  if (!file) return null;
  let model: string | null = null;
  let effort: string | null = null;
  const tools: string[] = [];
  let usage: CodexTotals | undefined;
  let text = "";
  try {
    const raw = fs.readFileSync(file);
    text = (file.endsWith(".zst") ? zlib.zstdDecompressSync(raw) : raw).toString("utf8");
  } catch {
    return null;
  }
  for (const l of text.split(/\r?\n/)) {
    if (!l.startsWith("{")) continue;
    try {
      const e = JSON.parse(l);
      const p = e.payload ?? {};
      if (p.type === "token_count" && p.info?.total_token_usage) {
        const tot = p.info.total_token_usage;
        usage = { input: tot.input_tokens ?? 0, cached: tot.cached_input_tokens ?? 0, output: tot.output_tokens ?? 0, context: p.info.last_token_usage?.input_tokens ?? usage?.context ?? 0 };
      }
      if (e.type === "turn_context") {
        model = typeof p.model === "string" ? p.model : model;
        const ef = p.effort ?? p.reasoning_effort ?? p.model_reasoning_effort;
        if (typeof ef === "string") effort = ef;
      }
      if (p.type === "additional_tools" && Array.isArray(p.tools))
        for (const ns of p.tools) for (const t of Array.isArray(ns?.tools) ? ns.tools : [ns]) if (t?.name) tools.push(ns?.name && ns.name !== t.name ? `${ns.name}.${t.name}` : t.name);
    } catch {}
  }
  return { model, effort, tools: uniq(tools), usage };
}

/** What one run used. Cached = the conversation re-read at each step (cheap); context = how big it is now. */
export interface RunUsage {
  tokensIn: number | null;
  tokensCached: number | null;
  tokensOut: number | null;
  contextTokens: number | null;
}

/**
 * Claude's run: totals from its "result" event, conversation size from its last own message. A run
 * that was stopped has no "result", so its messages are added up instead (each one counts once; the
 * same message is printed once per part it has).
 */
export function claudeRunUsage(stream: string): RunUsage {
  const r: RunUsage = { tokensIn: null, tokensCached: null, tokensOut: null, contextTokens: null };
  const sum = (u: any) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const byMessage = new Map<string, any>();
  let ended = false;
  for (const l of stream.split(/\r?\n/)) {
    if (!l.startsWith("{") || !l.includes('"usage"')) continue;
    try {
      const e = JSON.parse(l);
      // Helpers it started (parent_tool_use_id) have their own, separate conversation.
      if (e.type === "assistant" && !e.parent_tool_use_id && e.message?.usage) r.contextTokens = sum(e.message.usage) || r.contextTokens;
      if (e.type === "assistant" && e.message?.usage) byMessage.set(e.message.id ?? `n${byMessage.size}`, e.message.usage);
      if (e.type === "result" && e.usage) {
        ended = true;
        r.tokensIn = sum(e.usage);
        r.tokensCached = e.usage.cache_read_input_tokens ?? 0;
        r.tokensOut = e.usage.output_tokens ?? null;
      }
    } catch {}
  }
  if (!ended && byMessage.size) {
    const all = [...byMessage.values()];
    r.tokensIn = all.reduce((n, u) => n + sum(u), 0);
    r.tokensCached = all.reduce((n, u) => n + (u.cache_read_input_tokens ?? 0), 0);
    r.tokensOut = all.reduce((n, u) => n + (u.output_tokens ?? 0), 0);
  }
  return r;
}

/**
 * Codex's run. Its numbers add up over the whole conversation, so a continued conversation's earlier
 * total (before) is taken off. Without that earlier total the run's own share isn't known.
 */
export function codexRunUsage(turn: any, continued: boolean, before?: CodexTotals, after?: CodexTotals): RunUsage {
  const total = after ?? (turn ? { input: turn.input_tokens ?? 0, cached: turn.cached_input_tokens ?? 0, output: turn.output_tokens ?? 0, context: 0 } : null);
  if (!total) return { tokensIn: null, tokensCached: null, tokensOut: null, contextTokens: null };
  const contextTokens = after?.context || null;
  if (continued && !before) return { tokensIn: null, tokensCached: null, tokensOut: null, contextTokens };
  const less = (a: number, b?: number) => Math.max(0, a - (continued ? b ?? 0 : 0));
  return { tokensIn: less(total.input, before?.input), tokensCached: less(total.cached, before?.cached), tokensOut: less(total.output, before?.output), contextTokens };
}

/** SKILL.md folders up to a few levels below a directory. */
function skillDirs(dir: string, depth = 3): string[] {
  const out: string[] = [];
  const walk = (d: string, n: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name.toLowerCase() === "skill.md")) return void out.push(path.basename(d));
    // Hidden folders are skipped, except ".system" (where Codex keeps built-in skills such as image generation).
    if (n > 0) for (const e of entries) if (e.isDirectory() && (!e.name.startsWith(".") || e.name === ".system")) walk(path.join(d, e.name), n - 1);
  };
  walk(dir, depth);
  return out;
}

/** The names of the MCP servers in Codex's own settings (names only: the rest can hold secrets). */
export function codexOwnServers(home = os.homedir()): string[] {
  try {
    const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    return uniq([...toml.matchAll(/^\[mcp_servers\.("?)([^"\]\.]+)\1\]\s*(?:#.*)?$/gm)].map((m) => m[2]));
  } catch {
    return [];
  }
}

/** Did you choose a Windows sandbox in Codex's own settings? ([windows] sandbox = "...") */
export function codexSandboxChosen(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")): boolean {
  try {
    const toml = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    const table = /^\s*\[windows\]\s*(?:#.*)?$([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m.exec(toml)?.[1] ?? "";
    return /^\s*sandbox\s*=\s*["']\w/m.test(table) || /^\s*windows\.sandbox\s*=\s*["']\w/m.test(toml.split(/^\s*\[/m)[0]);
  } catch {
    return false;
  }
}

/** What's installed, from the CLIs' own config folders (used until a run reports the real list). */
export function scanInstalled(agent: AgentId, home = os.homedir()): Detected {
  if (agent === "codex") {
    const base = path.join(home, ".codex");
    let toml = "";
    try {
      toml = fs.readFileSync(path.join(base, "config.toml"), "utf8");
    } catch {}
    const plugins: string[] = [];
    const re = /^\[plugins\."([^"]+)"\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/gm;
    for (const m of toml.matchAll(re)) if (!/^\s*enabled\s*=\s*false/m.test(m[2])) plugins.push(m[1]);
    return { tools: [], plugins: uniq(plugins), skills: uniq(skillDirs(path.join(base, "skills"))), mcp_servers: codexOwnServers(home) };
  }
  const base = path.join(home, ".claude");
  const plugins: string[] = [];
  for (const sub of ["plugins/store", "plugins/synced", "plugins/marketplaces"])
    try {
      for (const e of fs.readdirSync(path.join(base, sub), { withFileTypes: true }))
        // Folders named by ids (e.g. a sync cache) aren't plugins; real names come from Claude's own run report.
        if (e.isDirectory() && !e.name.startsWith(".") && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(e.name)) plugins.push(e.name);
    } catch {}
  let mcp: string[] = [];
  try {
    mcp = Object.keys(JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers ?? {});
  } catch {}
  return { tools: [], plugins: uniq(plugins), skills: uniq(skillDirs(path.join(base, "skills"))), mcp_servers: uniq(mcp) };
}

/** Stores what was found. A run's own report replaces the config-file scan; a scan never overwrites a run's report from the last day. */
export function saveDetected(s: Studio, agent: AgentId, d: Detected, source: "run" | "config files") {
  const cur = s.db.get<any>("SELECT source, detected_at FROM agent_detected WHERE agent_id = ?", agent);
  if (source === "config files" && cur?.source === "run" && Date.now() - Date.parse(cur.detected_at) < 86_400_000) return;
  s.db.run(
    `INSERT INTO agent_detected (agent_id, tools, plugins, skills, mcp_servers, source, detected_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(agent_id) DO UPDATE SET tools=excluded.tools, plugins=excluded.plugins, skills=excluded.skills, mcp_servers=excluded.mcp_servers, source=excluded.source, detected_at=excluded.detected_at`,
    agent,
    JSON.stringify(d.tools),
    JSON.stringify(d.plugins),
    JSON.stringify(d.skills),
    JSON.stringify(d.mcp_servers),
    source,
    now(),
  );
}

export function getDetected(s: Studio): Partial<Record<AgentId, Detected & { source: string; detected_at: string }>> {
  const out: Partial<Record<AgentId, Detected & { source: string; detected_at: string }>> = {};
  for (const r of s.db.all<any>("SELECT * FROM agent_detected"))
    out[r.agent_id as AgentId] = { tools: json(r.tools, []), plugins: json(r.plugins, []), skills: json(r.skills, []), mcp_servers: json(r.mcp_servers, []), source: r.source, detected_at: r.detected_at };
  return out;
}

/** Fills in the config-file scan for both agents (at startup, and from the Team page's Refresh). */
export function refreshDetected(s: Studio, home = os.homedir()) {
  for (const a of ["claude", "codex"] as AgentId[]) {
    try {
      saveDetected(s, a, scanInstalled(a, home), "config files");
    } catch (e) {
      console.error("[core] skill scan failed:", e);
    }
  }
  return getDetected(s);
}
