// End-to-end: real HTTP server on loopback + the real MCP stdio server, driven by an MCP client.
// No AI CLI involved: this proves the plumbing an agent would use.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startServer, type ServerHandle } from "../src/server.js";
import { revokeSession } from "../src/domains/projects.js";
import { makeStudio, seedTwoProjects } from "./helpers.js";

const SECRET = "test-admin-secret-0123456789abcdef";
let env: ReturnType<typeof makeStudio>;
let srv: ServerHandle;
let seed: ReturnType<typeof seedTwoProjects>;
let base: string;

beforeAll(async () => {
  env = makeStudio();
  seed = seedTwoProjects(env.s);
  srv = await startServer(env.s, { adminSecret: SECRET, port: 0 });
  base = `http://127.0.0.1:${srv.port}`;
});
afterAll(async () => {
  await srv.close();
  env.cleanup();
});

const admin = (method: string, params: unknown = {}, secret = SECRET, origin?: string) =>
  fetch(`${base}/admin/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...(origin ? { origin } : {}) },
    body: JSON.stringify({ method, params }),
  });

describe("local server", () => {
  it("requires the admin secret and blocks foreign origins", async () => {
    expect((await admin("projects.list", {}, "wrong-secret-wrong-secret-xx")).status).toBe(401);
    expect((await admin("projects.list", {}, SECRET, "https://evil.example")).status).toBe(403);
    const ok = await admin("projects.list", {}, SECRET, "http://localhost:1420");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).result).toHaveLength(2);
  });

  it("agent API rejects browser origins and bad tokens", async () => {
    const r1 = await fetch(`${base}/agent/call`, { method: "POST", headers: { origin: "http://localhost:1420", authorization: `Bearer ${seed.aCodex}` }, body: "{}" });
    expect(r1.status).toBe(403);
    const r2 = await fetch(`${base}/agent/call`, { method: "POST", headers: { authorization: "Bearer nope" }, body: JSON.stringify({ name: "session_whoami" }) });
    expect(r2.status).toBe(401);
  });
});

describe("MCP server", () => {
  async function connect(token: string) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", path.resolve("services/mcp-server/src/index.ts")],
      env: { ...process.env, BRIMTAIL_SESSION_TOKEN: token, BRIMTAIL_CORE_URL: base } as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    return client;
  }
  const text = (r: any) => r.content[0].text as string;

  it("an authorized session lists tools and shares memory across agents", async () => {
    const codex = await connect(seed.aCodex);
    const claude = await connect(seed.aClaude);
    try {
      const tools = await codex.listTools();
      expect(tools.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["memory_create", "task_claim", "handoff_create", "session_start", "tools_use"]));
      // The rest stay out of the list (each would cost tokens on every step) but still work.
      expect(tools.tools.map((t) => t.name)).not.toContain("canvas_create");
      const viaUse = await codex.callTool({ name: "tools_use", arguments: { name: "project_get_progress" } });
      expect(viaUse.isError).toBeFalsy();
      const created = await codex.callTool({ name: "memory_create", arguments: { title: "Shared via MCP", content: "Hello from codex over MCP", category: "progress" } });
      expect(created.isError).toBeFalsy();
      const found = await claude.callTool({ name: "memory_search", arguments: { query: "hello codex" } });
      expect(JSON.parse(text(found))[0].title).toBe("Shared via MCP");
      const sneaky = await claude.callTool({ name: "memory_search", arguments: { query: "x", project_id: seed.B.id } });
      expect(sneaky.isError).toBe(true);
    } finally {
      await codex.close();
      await claude.close();
    }
  }, 60_000);

  it("a revoked or unknown session gets nothing", async () => {
    const bad = await connect("bts_unknown_token_value_000000000000000");
    try {
      await expect(bad.listTools()).rejects.toThrow(/Unknown session token/);
      const r = await bad.callTool({ name: "session_whoami", arguments: {} });
      expect(r.isError).toBe(true);
    } finally {
      await bad.close();
    }
    const b = await connect(seed.bClaude);
    try {
      expect(JSON.parse(text(await b.callTool({ name: "session_whoami", arguments: {} }))).project.id).toBe(seed.B.id);
      revokeSession(env.s, seed.bClaudeId);
      const r = await b.callTool({ name: "session_whoami", arguments: {} });
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/revoked/);
    } finally {
      await b.close();
    }
  }, 60_000);
});
