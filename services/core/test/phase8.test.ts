// Lean context (cheap memory lookups, updates-only reloads), model verification, installed-tool
// detection, playbooks, web preview, and the dashboard/theme settings.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { updateProject } from "../src/domains/projects.js";
import { sendMessage } from "../src/domains/messages.js";
import { createMemory } from "../src/domains/memories.js";
import { createTask } from "../src/domains/tasks.js";
import { analytics } from "../src/domains/analytics.js";
import * as pb from "../src/domains/playbooks.js";
import * as preview from "../src/domains/preview.js";
import { getDetected, parseClaudeInit, readCodexRollout, saveDetected, scanInstalled } from "../src/cliIntrospect.js";
import { buildPrompt } from "../src/managed.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

describe("lean context", () => {
  it("memory_search returns short hits unless full text is asked for", () => {
    const seed = seedTwoProjects(env.s);
    for (let i = 0; i < 15; i++) createMemory(env.s, seed.A.id, { title: `Login note ${i}`, content: `The login form ${"x".repeat(2000)} detail ${i}`, category: "progress" });
    const hits = call(env.s, seed.aClaude, "memory_search", { query: "login" });
    expect(hits.length).toBe(10); // default limit
    expect(hits[0].content).toBeUndefined();
    expect(hits[0]).toHaveProperty("snippet");
    expect(JSON.stringify(hits).length).toBeLessThan(5000); // ≈1,000 tokens for 10 hits (full text would be 20,000+ characters)
    const full = call(env.s, seed.aClaude, "memory_search", { query: "login", limit: 2, include_content: true });
    expect(full[0].content.length).toBeGreaterThan(2000);
  });

  it("project_get_updates returns only what changed since the last load", async () => {
    const seed = seedTwoProjects(env.s);
    expect(call(env.s, seed.aClaude, "project_get_updates", {}).since).toBeNull();
    call(env.s, seed.aClaude, "project_get_context", {});
    await new Promise((r) => setTimeout(r, 5));
    let u = call(env.s, seed.aClaude, "project_get_updates", {});
    expect(u.nothing_changed).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    const m = createMemory(env.s, seed.A.id, { title: "New decision", content: "Use SQLite", category: "architecture_decision" }).memory;
    const t = createTask(env.s, seed.A.id, { title: "Build it" });
    createMemory(env.s, seed.B.id, { title: "Other project memory", content: "x", category: "progress" });
    u = call(env.s, seed.aClaude, "project_get_updates", {});
    expect(u.memories.map((x: any) => x.id)).toEqual([m.id]);
    expect(u.memories[0].content).toBeUndefined();
    expect(u.tasks.map((x: any) => x.id)).toEqual([t.id]);
    expect(JSON.stringify(u)).not.toContain("Other project memory");
    expect(call(env.s, seed.aClaude, "project_get_updates", {}).nothing_changed).toBe(true);
  });

  it("long inbox messages are shortened and message_get returns the full text (this project only)", () => {
    const seed = seedTwoProjects(env.s);
    const long = sendMessage(env.s, seed.A.id, { recipient: "claude", body: `Start ${"word ".repeat(1000)}End` });
    const inbox = call(env.s, seed.aClaude, "agent_read_inbox", {});
    const m = inbox.messages.find((x: any) => x.id === long.id);
    expect(m.truncated).toBe(true);
    expect(m.body.length).toBeLessThan(1700);
    expect(m.read_by).toBeUndefined();
    expect(call(env.s, seed.aClaude, "message_get", { message_id: long.id }).body).toContain("End");
    expectCode(() => call(env.s, seed.bClaude, "message_get", { message_id: long.id }), "not_found");
  });

  it("records how much each tool returned, and Analytics adds it up per tool", () => {
    const seed = seedTwoProjects(env.s);
    call(env.s, seed.aClaude, "project_get_context", {});
    call(env.s, seed.aCodex, "project_get_context", {});
    const a = analytics(env.s, seed.A.id, 7);
    const row = a.loaded.find((r) => r.tool === "project_get_context")!;
    expect(row.calls).toBe(2);
    expect(row.approx_tokens).toBeGreaterThan(0);
    expect(row.claude_tokens).toBeGreaterThan(0);
    expect(analytics(env.s, seed.B.id, 7).loaded.find((r) => r.tool === "project_get_context")).toBeUndefined();
  });

  it("automatic runs that continue a conversation are told to fetch only updates", () => {
    const first = buildPrompt("P", "claude", "x", "unknown", [], { continuing: false, model: "opus", effort: "high" });
    const again = buildPrompt("P", "claude", "x", "unknown", [], { continuing: true });
    expect(first).toContain("Call session_start (once)");
    expect(first).toContain("model: opus, reasoning effort: high");
    expect(again).toContain("session_start with continuing: true");
    expect(buildPrompt("P", "claude", "x", "unknown", [], { handoffAt: 2 })).toContain("under 2% left");
    expect(first).toContain("under 10% left"); // the default
  });
});

describe("model verification and installed tools", () => {
  it("reads the model and tools from Claude's init event", () => {
    const stream = [
      '{"type":"system","subtype":"init","model":"claude-opus-4-6","tools":["Read","Bash"],"mcp_servers":[{"name":"brimtail-studio","status":"connected"}],"skills":["pdf"],"plugins":[{"name":"docs","path":"x"}]}',
      '{"type":"result","result":"ok"}',
    ].join("\n");
    expect(parseClaudeInit(stream)).toEqual({ model: "claude-opus-4-6", detected: { tools: ["Bash", "Read"], mcp_servers: ["brimtail-studio"], skills: ["pdf"], plugins: ["docs"] } });
    expect(parseClaudeInit("nothing")).toBeNull();
  });

  it("reads Codex's model, effort and tools from its own session log", () => {
    const home = fs.mkdtempSync(path.join(env.dir, "home-"));
    const dir = path.join(home, ".codex", "sessions", "2026", "12", "03");
    fs.mkdirSync(dir, { recursive: true });
    const thread = "22222222-2222-7222-8222-222222222222";
    fs.writeFileSync(
      path.join(dir, `rollout-2026-12-03T10-00-00-${thread}.jsonl`),
      [
        JSON.stringify({ type: "response_item", payload: { type: "additional_tools", tools: [{ type: "namespace", name: "image_gen", tools: [{ name: "imagegen" }] }] } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-astra", effort: "medium" } }),
      ].join("\n"),
    );
    expect(readCodexRollout(thread, home)).toEqual({ model: "gpt-6-astra", effort: "medium", tools: ["image_gen.imagegen"] });
    expect(readCodexRollout("../../etc", home)).toBeNull();
  });

  it("scans installed plugins, skills and MCP servers by name only", () => {
    const home = fs.mkdtempSync(path.join(env.dir, "home-"));
    fs.mkdirSync(path.join(home, ".codex", "skills", "synced", "zen-pdf"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "skills", "synced", "zen-pdf", "SKILL.md"), "x");
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      '[plugins."browser@openai-bundled"]\nenabled = true\n\n[plugins."old@x"]\nenabled = false\n\n[mcp_servers.blender]\ncommand = "secret-path"\nenv = { TOKEN = "abc" }\n',
    );
    const d = scanInstalled("codex", home);
    expect(d).toEqual({ tools: [], plugins: ["browser@openai-bundled"], skills: ["zen-pdf"], mcp_servers: ["blender"] });
    expect(JSON.stringify(d)).not.toContain("secret");
    // A run's own report wins over a later config scan.
    saveDetected(env.s, "codex", { ...d, tools: ["image_gen.imagegen"] }, "run");
    saveDetected(env.s, "codex", d, "config files");
    expect(getDetected(env.s).codex?.tools).toEqual(["image_gen.imagegen"]);
  });

  it("session_whoami shows the chosen model and what the CLI reported last run", () => {
    const seed = seedTwoProjects(env.s);
    env.s.db.run(
      "INSERT INTO managed_runs (id, project_id, agent, reason, status, model_requested, effort_requested, model_reported, effort_reported, started_at, finished_at) VALUES ('r1', ?, 'codex', 'test', 'succeeded', 'gpt-6-astra', 'high', 'gpt-6-astra', 'high', ?, ?)",
      seed.A.id,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const w = call(env.s, seed.aCodex, "session_whoami", {});
    expect(w.model.last_automatic_run.reported_by_cli).toEqual({ model: "gpt-6-astra", effort: "high" });
    expect(call(env.s, seed.aClaude, "session_whoami", {}).model.last_automatic_run).toBeNull();
  });
});

describe("playbooks", () => {
  it("agents save project playbooks; only the user publishes them to the shared library", () => {
    const seed = seedTwoProjects(env.s);
    const saved = call(env.s, seed.aClaude, "playbook_save", {
      title: "Python CLI tool",
      applies_to: "Small command-line tools",
      steps: ["Plan", "Build", "Test"],
      roles: { codex: "Fast at argparse and tests", claude: "Thorough reviews" },
      tools: ["pytest"],
      lessons: ["Write tests first"],
    });
    expect(saved).toMatchObject({ scope: "project", version: 1 });
    // Project B can't see A's project playbook.
    expect(call(env.s, seed.bClaude, "playbook_list", {})).toEqual([]);
    expectCode(() => call(env.s, seed.bClaude, "playbook_get", { playbook_id: saved.id }), "not_found");
    expectCode(() => pb.publishPlaybook(env.s, seed.A.id, saved.id, { actor: "claude", sessionId: null }), "forbidden");
    const lib = pb.publishPlaybook(env.s, seed.A.id, saved.id);
    expect(lib.scope).toBe("library");
    // Now every project sees the library copy, read-only for agents.
    const seen = call(env.s, seed.bClaude, "playbook_list", {});
    expect(seen.map((x: any) => x.id)).toEqual([lib.id]);
    expect(call(env.s, seed.bClaude, "playbook_get", { playbook_id: lib.id }).uses).toBe(1);
    expectCode(() => call(env.s, seed.bClaude, "playbook_save", { playbook_id: lib.id, title: "Hijack" }), "forbidden");
    // Updating the project one bumps its version; publishing again replaces the library copy.
    call(env.s, seed.aCodex, "playbook_save", { playbook_id: saved.id, title: "Python CLI tool", steps: ["Plan", "Build", "Test", "Package"] });
    const again = pb.publishPlaybook(env.s, seed.A.id, saved.id);
    expect(again.id).toBe(lib.id);
    expect(again.steps).toHaveLength(4);
  });
});

describe("web preview", () => {
  it("only you set the command, only local addresses are allowed, and the server's address is found", async () => {
    const seed = seedTwoProjects(env.s);
    const folder = fs.mkdtempSync(path.join(env.dir, "web-"));
    updateProject(env.s, seed.A.id, { root_path: folder });
    expectCode(() => preview.updatePreviewConfig(env.s, seed.A.id, { command: "npm run dev" }, { actor: "codex", sessionId: null }), "forbidden");
    expectCode(() => preview.updatePreviewConfig(env.s, seed.A.id, { url: "https://example.com" }), "invalid");
    expectCode(() => preview.startPreview(env.s, seed.A.id), "invalid"); // no command yet
    preview.updatePreviewConfig(env.s, seed.A.id, { command: "Write-Output '  Local:   http://localhost:5173/'; Start-Sleep -Seconds 20" });
    preview.startPreview(env.s, seed.A.id);
    expectCode(() => preview.startPreview(env.s, seed.A.id), "invalid"); // already running
    for (let i = 0; i < 100 && !preview.previewStatus(env.s, seed.A.id).url; i++) await new Promise((r) => setTimeout(r, 100));
    expect(preview.previewStatus(env.s, seed.A.id)).toMatchObject({ running: true, url: "http://localhost:5173/" });
    expect(call(env.s, seed.aClaude, "preview_status", {})).toMatchObject({ running: true, url: "http://localhost:5173/" });
    expect(call(env.s, seed.bClaude, "preview_status", {})).toMatchObject({ running: false, url: null });
    preview.stopPreview(env.s, seed.A.id);
    for (let i = 0; i < 100 && preview.previewStatus(env.s, seed.A.id).running; i++) await new Promise((r) => setTimeout(r, 100));
    expect(preview.previewStatus(env.s, seed.A.id).running).toBe(false);
  }, 20_000);
});

describe("dashboard and theme settings", () => {
  it("keeps only real colours and sensible widget sizes", () => {
    const s = env.s.updateSettings({
      theme_custom: { dark: { "--bg": "#000000", "--text": "red; background:url(x)", "bad name": "#fff" }, light: {} },
      dashboard: { widgets: [{ id: "health", span: 3 }, { id: "agents", span: 99 }] },
    } as any);
    expect(s.theme_custom.dark).toEqual({ "--bg": "#000000" });
    expect(s.dashboard.widgets).toEqual([{ id: "health", span: 3 }, { id: "agents", span: 2 }]);
  });
});

describe("fixes from the latest screenshots", () => {
  it("explains why a preview server stopped", () => {
    const dir = fs.mkdtempSync(path.join(env.dir, "py-"));
    fs.writeFileSync(path.join(dir, "app.py"), "print(1)");
    expect(preview.diagnose(dir, "npm run dev", [])).toMatch(/no package\.json.*Python project/);
    fs.writeFileSync(path.join(dir, "index.html"), "<p>hi</p>");
    expect(preview.diagnose(dir, "npm run dev", [])).toMatch(/python -m http\.server 8000/);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { start: "node x" } }));
    expect(preview.diagnose(dir, "npm run dev", [])).toBe('package.json has no "dev" script. Scripts it has: start.');
    expect(preview.diagnose(dir, "npm start", ["Error: listen EADDRINUSE: address already in use :::3000"])).toMatch(/already in use/);
    expect(preview.diagnose(dir, "vite", ["vite : The term 'vite' is not recognized as the name of a cmdlet"])).toMatch(/can't find "vite"/);
  });

  it("works out the model an agent really runs with: your pick, its config, or its last report", async () => {
    const { effectiveModel } = await import("../src/modelOptions.js");
    const home = fs.mkdtempSync(path.join(env.dir, "home-"));
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-6-astra"\nmodel_reasoning_effort = "medium"\n[plugins."x"]\nmodel = "not-this"\n');
    expect(effectiveModel("codex", { model: "", effort: "" }, null, home)).toEqual({ model: "gpt-6-astra", effort: "medium", source: "your Codex config" });
    expect(effectiveModel("codex", { model: "gpt-6", effort: "high" }, null, home)).toMatchObject({ model: "gpt-6", effort: "high", source: "picked in Brimtail" });
    expect(effectiveModel("claude", { model: "", effort: "" }, { model: "claude-opus-4-6", effort: null }, home)).toMatchObject({ model: "claude-opus-4-6", source: expect.stringContaining("last run") });
  });

  it("doesn't nag about memories waiting for review while the review switch is off", async () => {
    const { ADMIN } = await import("../src/adminApi.js");
    const seed = seedTwoProjects(env.s);
    env.s.updateSettings({ require_memory_review: true });
    call(env.s, seed.aClaude, "memory_create", { title: "Note", content: "x", category: "progress" });
    const has = () => (ADMIN["overview.get"](env.s, { project_id: seed.A.id }) as any).attention.some((a: any) => /awaiting review/.test(a.title));
    expect(has()).toBe(true);
    env.s.updateSettings({ require_memory_review: false });
    expect(has()).toBe(false);
  });
});
