import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ADMIN } from "../src/adminApi.js";
import { createProject, listSessions } from "../src/domains/projects.js";
import { call, makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("connect Claude Code via project .mcp.json", () => {
  it("writes a working config into the project folder and keeps other servers", () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "proj-"));
    fs.writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const p = createProject(env.s, { name: "P", root_path: folder });
    const r: any = ADMIN["sessions.authorize"](env.s, { project_id: p.id, agent_id: "claude", write_config: true });
    const cfg = JSON.parse(fs.readFileSync(path.join(folder, ".mcp.json"), "utf8"));
    expect(cfg.mcpServers.other.command).toBe("x");
    const entry = cfg.mcpServers["brimtail-studio"];
    expect(entry.command).toBe("node");
    expect(entry.env.BRIMTAIL_SESSION_TOKEN).toBe(r.token);
    expect(call(env.s, entry.env.BRIMTAIL_SESSION_TOKEN, "session_whoami").project.id).toBe(p.id);
  });

  it("writes Codex's per-folder config, keeps other settings, and replaces an old Brimtail block", () => {
    const folder = fs.mkdtempSync(path.join(env.dir, "codex-"));
    fs.mkdirSync(path.join(folder, ".codex"));
    const file = path.join(folder, ".codex", "config.toml");
    fs.writeFileSync(file, 'model = "gpt-5"\n\n[mcp_servers.blender]\ncommand = "uvx"\n');
    const p = createProject(env.s, { name: "C", root_path: folder });
    const r1: any = ADMIN["sessions.authorize"](env.s, { project_id: p.id, agent_id: "codex", write_config: true });
    const r2: any = ADMIN["sessions.authorize"](env.s, { project_id: p.id, agent_id: "codex", write_config: true });
    const text = fs.readFileSync(file, "utf8");
    expect(r2.config_file).toBe(file);
    expect(text).toContain('model = "gpt-5"');
    expect(text).toContain("[mcp_servers.blender]");
    expect(text.match(/\[mcp_servers\.brimtail-studio\]/g)).toHaveLength(1); // replaced, not duplicated
    expect(text).toContain(r2.token);
    expect(text).not.toContain(r1.token);
    // Windows paths are valid TOML (backslashes escaped).
    expect(text).toMatch(/args = \["[A-Za-z]:\\\\/);
    const token = /BRIMTAIL_SESSION_TOKEN = "([^"]+)"/.exec(text)![1];
    expect(call(env.s, token, "session_whoami")).toMatchObject({ agent: "codex", project: { id: p.id } });
  });

  it("only the user can install/uninstall the CLIs, and only the two known packages", async () => {
    const { startCliJob, CLI_PACKAGES } = await import("../src/domains/integrations.js");
    expect(CLI_PACKAGES).toEqual({ claude: "@anthropic-ai/claude-code", codex: "@openai/codex" });
    expect(() => startCliJob(env.s, "claude", "install", { actor: "codex", sessionId: "x" })).toThrow(/Only the user/);
    expect(() => startCliJob(env.s, "rm -rf" as any, "install")).toThrow(/Unknown agent/);
    expect(() => startCliJob(env.s, "claude", "reinstall" as any)).toThrow(/Unknown action/);
  });

  it("refuses without a folder, and revokes the key if the file can't be written", () => {
    const p = createProject(env.s, { name: "No folder" });
    expect(() => ADMIN["sessions.authorize"](env.s, { project_id: p.id, agent_id: "claude", write_config: true })).toThrow(/Link a folder/);
    const folder = fs.mkdtempSync(path.join(env.dir, "bad-"));
    fs.writeFileSync(path.join(folder, ".mcp.json"), "{ not json");
    const q = createProject(env.s, { name: "Bad file", root_path: folder });
    expect(() => ADMIN["sessions.authorize"](env.s, { project_id: q.id, agent_id: "claude", write_config: true })).toThrow(/not valid JSON/);
    expect(listSessions(env.s, q.id).every((x) => x.status === "revoked")).toBe(true);
  });
});
