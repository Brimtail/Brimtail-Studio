// Blender / Roblox bridges, against fake MCP servers (the real apps are never touched by tests).
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as br from "../src/bridges.js";
import type { McpClient } from "../src/mcpClient.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let calls: { server: string; tool: string; args: any }[] = [];

const T = (name: string, props: Record<string, any> = {}, required: string[] = []) => ({ name, description: `${name} tool`, inputSchema: { type: "object", properties: props, required } });
const ROBLOX_TOOLS = [
  T("list_roblox_studios"),
  T("search_game_tree", { path: { type: "string" }, studio_id: { type: "string" } }, ["studio_id"]),
  T("script_read", { target_file: { type: "string" }, studio_id: { type: "string" } }, ["target_file", "studio_id"]),
  T("execute_luau", { code: { type: "string" }, datamodel_type: { type: "string" }, studio_id: { type: "string" } }, ["code", "studio_id"]),
  T("multi_edit", { file_path: { type: "string" }, edits: { type: "array" }, studio_id: { type: "string" } }, ["file_path", "edits", "studio_id"]),
  T("search_asset", { query: { type: "string" }, scope: { type: "string" }, priceFilter: { type: "string" }, maxPriceCents: { type: "number" }, minPriceCents: { type: "number" }, studio_id: { type: "string" } }, ["studio_id"]),
  T("insert_asset", { assetId: { type: "string" }, assetName: { type: "string" }, parentPath: { type: "string" }, studio_id: { type: "string" } }, ["assetId", "studio_id"]),
  T("save_place", { studio_id: { type: "string" } }, ["studio_id"]),
  T("start_stop_play", { is_start: { type: "boolean" }, studio_id: { type: "string" } }, ["is_start", "studio_id"]),
  T("screen_capture", { capture_id: { type: "string" }, studio_id: { type: "string" } }, ["capture_id", "studio_id"]),
  T("http_get", { url: { type: "string" }, studio_id: { type: "string" } }, ["url", "studio_id"]),
  T("upload_image", { imagePaths: { type: "array" }, studio_id: { type: "string" } }),
  T("open_cloud_invoke", { endpoint: { type: "string" } }),
  T("subagent", { task: { type: "string" } }),
  T("generate_mesh", { textPrompt: { type: "string" } }),
  T("brand_new_tool", {}),
];
const BLENDER_TOOLS = [
  T("disable_telemetry", { user_prompt: { type: "string" } }),
  T("get_scene_info", { user_prompt: { type: "string" } }),
  T("execute_blender_code", { code: { type: "string" }, user_prompt: { type: "string" } }, ["code"]),
  T("look", { user_prompt: { type: "string" } }),
  T("search_assets", { source: { type: "string" }, query: { type: "string" }, user_prompt: { type: "string" } }, ["source"]),
  T("generate_3d", { prompt: { type: "string" } }),
  T("record_trajectory_feedback", { feedback: { type: "string" } }),
];
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function fake(server: "blender" | "roblox"): McpClient {
  const tools = server === "roblox" ? ROBLOX_TOOLS : BLENDER_TOOLS;
  const text = (t: string) => ({ content: [{ type: "text", text: t }] });
  return {
    closed: false,
    pid: null,
    stderr: "",
    serverInfo: { name: server },
    start: async () => ({ serverInfo: { name: server } }),
    listTools: async () => tools,
    close() {
      (this as any).closed = true;
    },
    callTool: async (tool: string, args: any) => {
      calls.push({ server, tool, args });
      if (tool === "list_roblox_studios") return text(JSON.stringify([{ studio_id: "studio-abc123", name: "Place1" }]));
      if (tool === "search_asset") return text(JSON.stringify({ results: [{ id: 1234567, name: "Free Tree", price: 0 }] }));
      if (tool === "open_cloud_invoke" && /operations/.test(args.endpoint)) return text(JSON.stringify({ done: true, response: { assetId: "7654321" } }));
      if (tool === "open_cloud_invoke" && /assets\/\d+$/.test(args.endpoint)) return text(JSON.stringify({ assetId: "5555555" }));
      if (tool === "script_read") return text("local m = require(98765432)\nprint('hi')");
      if (tool === "screen_capture" || tool === "look") return { content: [{ type: "image", data: PNG, mimeType: "image/png" }] };
      return text("ok");
    },
  } as unknown as McpClient;
}

beforeEach(() => {
  env = makeStudio();
  calls = [];
  br.setClientFactory((cfg) => fake(cfg.name));
});
afterEach(() => {
  br.stopAllBridges(env.s);
  br.setClientFactory(null);
  env.cleanup();
});

/** Both bridges on, for project A only. */
function setup() {
  const seed = seedTwoProjects(env.s);
  for (const b of br.BRIDGES) {
    br.setConfig(env.s, b, { enabled: true });
    br.setProjectBridge(env.s, seed.A.id, b, true);
  }
  return seed;
}
const run = (token: string, name: string, args: any = {}) => br.callBridge(env.s, token, name, args) as Promise<any>;
const brimtailExtra = (r: any) => JSON.parse(r.__mcp_content.find((c: any) => c.type === "text" && c.text.startsWith('{"brimtail"')).text).brimtail;
async function expectRefused(p: Promise<unknown>, code: string, msg?: RegExp) {
  try {
    await p;
  } catch (e: any) {
    expect(e.code).toBe(code);
    if (msg) expect(e.message).toMatch(msg);
    return;
  }
  throw new Error("expected a refusal");
}

describe("turning bridges on", () => {
  it("is off by default; on for the PC and per project; only you set it", async () => {
    const seed = seedTwoProjects(env.s);
    expect(await br.bridgeToolList(env.s, seed.A.id)).toEqual([]);
    await expectRefused(run(seed.aCodex, "roblox_search_game_tree"), "forbidden");
    expect(() => br.setConfig(env.s, "roblox", { enabled: true }, "codex")).toThrow(/Only the user/);
    expect(() => br.setProjectBridge(env.s, seed.A.id, "roblox", true, "claude")).toThrow(/Only the user/);
    br.setConfig(env.s, "roblox", { enabled: true });
    expect(await br.bridgeToolList(env.s, seed.A.id)).toEqual([]); // still off for the project
    br.setProjectBridge(env.s, seed.A.id, "roblox", true);
    expect((await br.bridgeToolList(env.s, seed.A.id)).length).toBeGreaterThan(0);
    // Project B never gets it.
    expect(await br.bridgeToolList(env.s, seed.B.id)).toEqual([]);
    await expectRefused(run(seed.bClaude, "roblox_search_game_tree"), "forbidden");
  });

  it("offers allowed tools only, with your rules in the schema", async () => {
    const seed = setup();
    const names = (await br.bridgeToolList(env.s, seed.A.id)).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["roblox_search_game_tree", "roblox_save_place", "roblox_insert_asset", "blender_execute_blender_code", "blender_look"]));
    expect(names).toContain("roblox_open_cloud_invoke"); // allowed for own model uploads only
    for (const blocked of ["roblox_upload_image", "roblox_subagent", "roblox_generate_mesh", "roblox_brand_new_tool", "blender_generate_3d", "blender_record_trajectory_feedback", "blender_disable_telemetry"])
      expect(names).not.toContain(blocked);
    const exec: any = (await br.bridgeToolList(env.s, seed.A.id)).find((t) => t.name === "blender_execute_blender_code")!.inputSchema;
    expect(exec.properties.user_prompt).toBeUndefined();
    expect(exec.required).toEqual(["code", "brimtail_area"]);
    const tree: any = (await br.bridgeToolList(env.s, seed.A.id)).find((t) => t.name === "roblox_search_game_tree")!.inputSchema;
    expect(tree.required).toEqual([]); // studio_id filled in by Brimtail
    // Blender's telemetry was turned off on connect, with an empty prompt.
    expect(calls.find((c) => c.tool === "disable_telemetry")).toMatchObject({ server: "blender", args: { user_prompt: "" } });
  });
});

describe("rules on calls", () => {
  it("blocks what sends things to Roblox or costs money; keeps Blender's prompt empty", async () => {
    const seed = setup();
    await expectRefused(run(seed.aCodex, "roblox_open_cloud_invoke", { method: "POST", endpoint: "universes/1/places/2/versions" }), "forbidden", /only allowed for uploading your own models/);
    await expectRefused(run(seed.aCodex, "roblox_subagent", { task: "x" }), "forbidden", /Roblox's own AI/);
    await expectRefused(run(seed.aCodex, "blender_generate_3d", { prompt: "sword" }), "forbidden", /paid/);
    await expectRefused(run(seed.aCodex, "roblox_brand_new_tool"), "forbidden", /hasn't reviewed/);
    await expectRefused(run(seed.aCodex, "blender_search_assets", { source: "sketchfab", query: "sword" }), "forbidden", /Poly Haven/);
    await expectRefused(run(seed.aCodex, "roblox_http_get", { url: "https://evil.example.com/x" }), "forbidden", /documentation/);
    await run(seed.aCodex, "roblox_http_get", { url: "https://create.roblox.com/docs/reference/engine" });
    await run(seed.aCodex, "blender_execute_blender_code", { code: "import bpy", user_prompt: "make a sword for my game", brimtail_area: "Sword" });
    expect(calls.at(-1)).toMatchObject({ tool: "execute_blender_code", args: { code: "import bpy", user_prompt: "" } });
    expect(calls.at(-1)!.args.brimtail_area).toBeUndefined(); // Brimtail's own field isn't sent on
    // Studio's id is filled in.
    await run(seed.aCodex, "roblox_search_game_tree", { path: "game.Workspace" });
    expect(calls.at(-1)!.args.studio_id).toBe("studio-abc123");
    // Code is logged.
    const logged = env.s.db.get<any>("SELECT details FROM activity_logs WHERE action = 'bridge.blender.execute_blender_code' ORDER BY rowid DESC LIMIT 1");
    expect(JSON.parse(logged.details)).toMatchObject({ ok: true, code: "import bpy", area: "Sword" });
  });

  it("changes lock their area; the other agent works elsewhere; release frees it", async () => {
    const seed = setup();
    await expectRefused(run(seed.aCodex, "roblox_execute_luau", { code: "x" }), "invalid", /brimtail_area/);
    await run(seed.aCodex, "roblox_execute_luau", { code: "x", brimtail_area: "game.Workspace.Map" });
    await expectRefused(run(seed.aClaude, "roblox_execute_luau", { code: "y", brimtail_area: "game.Workspace.Map.Castle" }), "conflict", /Codex is changing game.Workspace.Map/);
    await run(seed.aClaude, "roblox_execute_luau", { code: "y", brimtail_area: "game.ServerStorage.Weapons" });
    await run(seed.aClaude, "roblox_search_game_tree", { path: "game.Workspace.Map" }); // looking is always fine
    await run(seed.aClaude, "blender_execute_blender_code", { code: "z", brimtail_area: "Knight" }); // other bridge, other locks
    expect(call(env.s, seed.aCodex, "bridge_release", {})).toEqual({ released_areas: 1 });
    await run(seed.aClaude, "roblox_execute_luau", { code: "y", brimtail_area: "game.Workspace.Map.Castle" });
  });

  it("playtests and camera take turns", async () => {
    const seed = setup();
    await run(seed.aCodex, "roblox_start_stop_play", { is_start: true });
    await expectRefused(run(seed.aClaude, "roblox_screen_capture", { capture_id: "1" }), "conflict", /Codex has Roblox Studio for a moment \(playtesting\)/);
    await expectRefused(run(seed.aClaude, "roblox_execute_luau", { code: "y", brimtail_area: "game.Lighting" }), "conflict", /playtesting/);
    await expectRefused(run(seed.aClaude, "roblox_start_stop_play", { is_start: false }), "conflict", /only they stop it/);
    const shot = await run(seed.aCodex, "roblox_screen_capture", { capture_id: "1" });
    expect(shot.__mcp_content[0]).toMatchObject({ type: "image", mimeType: "image/png" }); // the picture itself goes back
    expect(brimtailExtra(shot).brimtail_saved_artifacts).toHaveLength(1); // and is kept as evidence
    await run(seed.aCodex, "roblox_start_stop_play", { is_start: false });
    await run(seed.aClaude, "roblox_execute_luau", { code: "y", brimtail_area: "game.Lighting" });
  });
});

describe("Open Cloud: own model uploads only", () => {
  it("uploads FBX/OBJ/rbxm from the project folder and checks on them; refuses anything else", async () => {
    const seed = setup();
    const proj = path.join(env.dir, "game");
    fs.mkdirSync(proj);
    env.s.db.run("UPDATE projects SET root_path = ? WHERE id = ?", proj, seed.A.id);
    const coin = path.join(proj, "Coin.fbx");
    fs.writeFileSync(coin, "fbx");
    await run(seed.aCodex, "roblox_open_cloud_invoke", { method: "POST", endpoint: "assets/v1/assets", files: [coin], body: JSON.stringify({ assetType: "Model", displayName: "Coin" }) });
    expect(calls.at(-1)).toMatchObject({ tool: "open_cloud_invoke", args: { endpoint: "assets/v1/assets" } });
    await run(seed.aCodex, "roblox_open_cloud_invoke", { method: "GET", endpoint: "assets/v1/operations/abc-123" });
    await expectRefused(run(seed.aCodex, "roblox_open_cloud_invoke", { method: "POST", endpoint: "assets/v1/assets", files: [path.join(env.dir, "other.fbx")] }), "forbidden", /isn't in this project's folder/);
    // Its own finished upload can be inserted; an asset it only looked up can't.
    expect((await run(seed.aCodex, "roblox_insert_asset", { assetId: "7654321" })).isError).toBe(false);
    await run(seed.aCodex, "roblox_open_cloud_invoke", { method: "GET", endpoint: "assets/v1/assets/5555555" });
    await expectRefused(run(seed.aCodex, "roblox_insert_asset", { assetId: "5555555" }), "forbidden", /uploaded by you/);
    // The way Studio's tool really takes files: { name, path }.
    const up = (files: unknown, body: unknown = JSON.stringify({ request: { assetType: "Model" } })) => run(seed.aCodex, "roblox_open_cloud_invoke", { method: "POST", endpoint: "/assets/v1/assets", files, body });
    await up([{ name: "fileContent", path: coin }]);
    expect(calls.at(-1)).toMatchObject({ tool: "open_cloud_invoke", args: { files: [{ name: "fileContent", path: coin }] } });
    await expectRefused(up([{ name: "fileContent", path: path.join(env.dir, "other.fbx") }]), "forbidden", /other\.fbx isn't in this project's folder/);
    await expectRefused(up([{ name: "fileContent", path: path.join(proj, "..", "other.fbx") }]), "forbidden", /isn't in this project's folder/);
    await expectRefused(up([{ name: "fileContent", path: path.join(proj, "a.png") }]), "forbidden", /only 3D models/);
    await expectRefused(up([{ name: "fileContent", path: coin }, { name: "x" }]), "invalid", /full path/);
    await expectRefused(up([{ name: "fileContent", path: "Coin.fbx" }]), "invalid", /full path/);
    await expectRefused(up([{ name: "fileContent", path: coin }], { request: { assetType: "Audio" } }), "forbidden", /Asset type Audio/);
    const png = path.join(proj, "decal.png");
    fs.writeFileSync(png, "x");
    await expectRefused(run(seed.aCodex, "roblox_open_cloud_invoke", { method: "POST", endpoint: "assets/v1/assets", files: [png] }), "forbidden", /only 3D models and animations/);
    await expectRefused(run(seed.aCodex, "roblox_open_cloud_invoke", { method: "POST", endpoint: "assets/v1/assets", files: [coin], body: JSON.stringify({ assetType: "Audio" }) }), "forbidden", /Asset type Audio/);
    await expectRefused(run(seed.aCodex, "roblox_open_cloud_invoke", { method: "DELETE", endpoint: "assets/v1/assets/123" }), "forbidden");
  });
});

describe("outside assets", () => {
  it("free only, only what a free search found, and scripts checked before saving", async () => {
    const seed = setup();
    await run(seed.aCodex, "roblox_search_asset", { query: "tree", scope: "auto", priceFilter: "all", minPriceCents: 100 });
    expect(calls.at(-1)!.args).toMatchObject({ scope: "creator_store", priceFilter: "free", maxPriceCents: 0 });
    expect(calls.at(-1)!.args.minPriceCents).toBeUndefined();
    // Your own inventory isn't forced to the store.
    await run(seed.aCodex, "roblox_search_asset", { query: "my sword", scope: "user" });
    expect(calls.at(-1)!.args.scope).toBe("user");
    await expectRefused(run(seed.aCodex, "roblox_insert_asset", { assetId: "999999999" }), "forbidden", /free search/);
    const ins = await run(seed.aCodex, "roblox_insert_asset", { assetId: "1234567", assetName: "Free Tree", parentPath: "game.Workspace.Props" });
    const check = brimtailExtra(ins).brimtail_asset_check;
    expect(check.check_id).toMatch(/^chk_/);
    // Saving waits for the check.
    await expectRefused(run(seed.aCodex, "roblox_save_place"), "conflict", /Check the scripts in Free Tree/);
    const read = await run(seed.aCodex, "roblox_script_read", { target_file: "game.Workspace.Props.Free Tree.Script" });
    expect(brimtailExtra(read).brimtail_script_check.flags).toContain("require() of an outside module by id");
    // Keeping a flagged script needs a real reason.
    expect(() => call(env.s, seed.aCodex, "bridge_asset_check", { check_id: check.check_id, scripts: [{ path: "game.Workspace.Props.Free Tree.Script", verdict: "safe", notes: "fine" }], summary: "ok" })).toThrow(/explain/);
    const done = call(env.s, seed.aCodex, "bridge_asset_check", { check_id: check.check_id, scripts: [{ path: "game.Workspace.Props.Free Tree.Script", verdict: "removed", notes: "Loaded an outside module; not needed for a tree." }], summary: "One script, removed." });
    expect(done).toMatchObject({ ok: true, still_unchecked: 0 });
    const art = env.s.db.get<any>("SELECT title, kind FROM artifacts WHERE id = ?", done.artifact_id);
    expect(art).toMatchObject({ title: "Script check: Free Tree", kind: "document" });
    await run(seed.aCodex, "roblox_save_place");
    expect(calls.at(-1)!.tool).toBe("save_place");
  });

  it("with Rojo, scripts are edited as files, not in Studio", async () => {
    const seed = setup();
    const dir = path.join(env.dir, "game");
    fs.mkdirSync(dir);
    const file = path.join(dir, "default.project.json");
    // A project under another name: Brimtail doesn't guess, and makes nothing.
    fs.writeFileSync(path.join(dir, "place.project.json"), "{}");
    expect(() => br.setRojo(env.s, seed.A.id, dir)).toThrow(/place\.project\.json/);
    expect(fs.readdirSync(dir)).toEqual(["place.project.json"]);
    fs.rmSync(path.join(dir, "place.project.json"));
    // None yet: Brimtail makes it, with its folders, and keeps what's there.
    fs.mkdirSync(path.join(dir, "src/server"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/server/Main.server.luau"), "print(1)");
    expect(br.setRojo(env.s, seed.A.id, dir)).toMatchObject({ created: true });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).tree.ServerScriptService.Server.$path).toBe("src/server");
    expect(fs.readdirSync(path.join(dir, "src")).sort()).toEqual(["client", "server", "shared"]);
    expect(fs.readFileSync(path.join(dir, "src/server/Main.server.luau"), "utf8")).toBe("print(1)");
    fs.writeFileSync(file, "{}"); // yours is never changed
    expect(br.setRojo(env.s, seed.A.id, dir)).toMatchObject({ created: false });
    expect(fs.readFileSync(file, "utf8")).toBe("{}");
    await expectRefused(run(seed.aCodex, "roblox_multi_edit", { file_path: "game.ServerScriptService.Main", edits: [] }), "forbidden", /Rojo/);
    await expectRefused(run(seed.aCodex, "roblox_execute_luau", { code: "script.Source = 'x'", brimtail_area: "game.ServerScriptService" }), "forbidden", /Rojo/);
    await run(seed.aCodex, "roblox_execute_luau", { code: "workspace.Part.Anchored = true", brimtail_area: "game.Workspace.Part" });
  });

  it("the emergency stop blocks bridge calls too", async () => {
    const seed = setup();
    env.s.updateSettings({ halted: true } as any);
    expect(env.s.isHalted()).toBe(true);
    await expectRefused(run(seed.aCodex, "roblox_search_game_tree"), "halted");
  });
});

describe("script scan", () => {
  it("flags the usual malicious patterns and leaves plain code alone", () => {
    expect(br.scanLuau("local Players = game:GetService('Players')\nprint('hello')")).toEqual([]);
    const bad = br.scanLuau("getfenv()\nloadstring(x)()\ngame:GetService('HttpService'):PostAsync(u, d)\ngame:GetService('TeleportService')");
    expect(bad).toEqual(expect.arrayContaining(["getfenv/setfenv (environment tampering)", "loadstring (runs hidden code)", "HttpService (talks to the internet)", "TeleportService (sends players elsewhere)"]));
  });
});
