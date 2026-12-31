// Connection settings for ONE authorized session. Files are only ever written into the
// project's own folder (.mcp.json for Claude Code, .codex/config.toml for Codex), and only
// when the user ticks "connect automatically". Global tool settings are never touched.
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "@brimtail/shared-types";
import type { Studio } from "./studio.js";
import { nodeCommand } from "./tools.js";

export function mcpShimPath(): string {
  return process.env.BRIMTAIL_MCP_SHIM ?? path.resolve(process.cwd(), "services/mcp-server/dist/index.js");
}

/**
 * Writes (or merges into) <project folder>/.mcp.json so Claude Code sessions opened in
 * that folder can use this ONE authorized session. Other MCP servers in the file are kept.
 * The key stays on this PC; it never passes through chat or the clipboard.
 */
export function writeClaudeProjectConfig(s: Studio, rootPath: string, token: string): string {
  const file = path.join(rootPath, ".mcp.json");
  let existing: any = {};
  if (fs.existsSync(file)) {
    try {
      existing = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`${file} exists but is not valid JSON; fix or remove it first`);
    }
  }
  const next = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers ?? {}),
      "brimtail-studio": { type: "stdio", command: nodeCommand(), args: [mcpShimPath()], env: { BRIMTAIL_SESSION_TOKEN: token, BRIMTAIL_DATA_DIR: s.dataDir } },
    },
  };
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8");
  return file;
}

const CODEX_BEGIN = "# >>> brimtail-studio (written by Brimtail Studio; revoke the session in the app to cut access)";
const CODEX_END = "# <<< brimtail-studio";

/** TOML basic string (same escaping rules as JSON for our values: paths, keys). */
const tomlStr = (v: string) => JSON.stringify(v);

/**
 * Writes the Brimtail block into <project folder>/.codex/config.toml (Codex's per-folder settings),
 * so only Codex chats opened in that folder get this ONE authorized session. Anything else in the
 * file is kept; an earlier Brimtail block is replaced.
 */
export function writeCodexProjectConfig(s: Studio, rootPath: string, token: string): string {
  const dir = path.join(rootPath, ".codex");
  const file = path.join(dir, "config.toml");
  let existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const start = existing.indexOf(CODEX_BEGIN);
  const end = existing.indexOf(CODEX_END);
  if (start !== -1 && end > start) existing = existing.slice(0, start) + existing.slice(end + CODEX_END.length);
  if (/^\s*\[mcp_servers\.["']?brimtail-studio["']?[\].]/m.test(existing))
    throw new Error(`${file} already defines a brimtail-studio server outside the Brimtail block; remove it first`);
  const block = [
    CODEX_BEGIN,
    "[mcp_servers.brimtail-studio]",
    `command = ${JSON.stringify(nodeCommand())}`,
    `args = [${tomlStr(mcpShimPath())}]`,
    "",
    "[mcp_servers.brimtail-studio.env]",
    `BRIMTAIL_SESSION_TOKEN = ${tomlStr(token)}`,
    `BRIMTAIL_DATA_DIR = ${tomlStr(s.dataDir)}`,
    CODEX_END,
  ].join("\n");
  const body = existing.trimEnd();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, (body ? body + "\n\n" : "") + block + "\n", "utf8");
  return file;
}

export function mcpConfigSnippets(s: Studio, agent: AgentId, token: string) {
  const shim = mcpShimPath();
  const env = { BRIMTAIL_SESSION_TOKEN: token, BRIMTAIL_DATA_DIR: s.dataDir };
  if (agent === "claude") {
    return {
      kind: "claude",
      note: "Add to a .mcp.json in the project folder (or run the command). Keep this token private; revoke the session to cut access.",
      json: JSON.stringify({ mcpServers: { "brimtail-studio": { command: nodeCommand(), args: [shim], env } } }, null, 2),
      command: `claude mcp add brimtail-studio --env BRIMTAIL_SESSION_TOKEN=${token} --env BRIMTAIL_DATA_DIR="${s.dataDir}" -- ${nodeCommand() === "node" ? "node" : `"${nodeCommand()}"`} "${shim}"`,
    };
  }
  return {
    kind: "codex",
    note: "Add to ~/.codex/config.toml (or a project-scoped Codex config). Keep this token private; revoke the session to cut access.",
    toml: [
      "[mcp_servers.brimtail-studio]",
      `command = ${JSON.stringify(nodeCommand())}`,
      `args = [${JSON.stringify(shim)}]`,
      `env = { BRIMTAIL_SESSION_TOKEN = ${JSON.stringify(token)}, BRIMTAIL_DATA_DIR = ${JSON.stringify(s.dataDir)} }`,
    ].join("\n"),
  };
}
