#!/usr/bin/env node
// Brimtail Studio MCP server (stdio). A thin proxy: it holds NO data and makes NO
// authorization decisions. It forwards every call to the studio core with this
// session's token; the core decides which project (if any) the session may touch.
//
//   BRIMTAIL_SESSION_TOKEN  required, issued when you authorize a session in the app
//   BRIMTAIL_DATA_DIR       where daemon.json (the core's port) lives
//   BRIMTAIL_CORE_URL       optional override, e.g. http://127.0.0.1:47821
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

// The key comes from `--token-file <path>` (managed mode: the key never appears on a command
// line, only the path does) or from the BRIMTAIL_SESSION_TOKEN environment variable.
function readToken(): string {
  const i = process.argv.indexOf("--token-file");
  if (i !== -1 && process.argv[i + 1]) {
    try {
      return fs.readFileSync(process.argv[i + 1], "utf8").trim();
    } catch {
      return "";
    }
  }
  return process.env.BRIMTAIL_SESSION_TOKEN ?? "";
}
const token = readToken();

function coreUrl(): string {
  if (process.env.BRIMTAIL_CORE_URL) return process.env.BRIMTAIL_CORE_URL;
  const dir = process.env.BRIMTAIL_DATA_DIR ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "BrimtailStudio");
  try {
    const { port } = JSON.parse(fs.readFileSync(path.join(dir, "daemon.json"), "utf8"));
    return `http://127.0.0.1:${port}`;
  } catch {
    throw new Error("Brimtail Studio is not running. Open the Brimtail Studio app first.");
  }
}

async function core(method: "GET" | "POST", route: string, body?: unknown) {
  const res = await fetch(coreUrl() + route, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? `Studio error ${res.status}`);
  if (!data || (method === "POST" ? data.result === undefined : !Array.isArray(data.tools))) {
    throw new Error("Brimtail Studio returned an unreadable reply.");
  }
  return data;
}

// A connected chat is told where to work, and which folder is a backup, before anything else.
// Brimtail closed or slow: the tools say it later (session_start, brimtail_check).
const hello = await Promise.race([core("GET", "/agent/tools").catch(() => null), new Promise<null>((r) => setTimeout(r, 3000, null))]);
const instructions: string | undefined = hello?.instructions || undefined;
const server = new Server({ name: "brimtail-studio", version: "1.0.0" }, { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) });

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const { tools } = await core("GET", "/agent/tools");
  return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    const { result } = await core("POST", "/agent/call", { name: req.params.name, arguments: req.params.arguments ?? {} });
    // Blender/Roblox results come back as they are (pictures stay pictures).
    if (result && Array.isArray(result.__mcp_content)) return { content: result.__mcp_content, isError: !!result.isError };
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (e: any) {
    return { isError: true, content: [{ type: "text", text: String(e?.message ?? e) }] };
  }
});

if (!token) {
  console.error("BRIMTAIL_SESSION_TOKEN is not set. Authorize a session in Brimtail Studio and use the config it gives you.");
}
await server.connect(new StdioServerTransport());
