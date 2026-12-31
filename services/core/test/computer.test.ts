// Computer control (Codex clicks in an app you agreed to), and the warning when Studio is minimized.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { setRojo, callBridge, setClientFactory, setConfig, setProjectBridge, setViewCheckMs } from "../src/bridges.js";
import fs from "node:fs";
import path from "node:path";
import * as computer from "../src/computer.js";
import { sendMessage } from "../src/domains/messages.js";
import { USER } from "../src/studio.js";
import { setPaused } from "../src/domains/pause.js";
import { setWindowHost, type Act, type WindowHost } from "../src/windowHelper.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let seed: ReturnType<typeof seedTwoProjects>;
let acts: Act[];
let minimized: boolean;
let fail: string | null;
let closed: number;
let calm: () => boolean;
let onAct: (() => void) | null;
const rpc = (m: string, p: any = {}) => ADMIN[m](env.s, p) as any;
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const codex = (name: string, args: any = {}) => Promise.resolve().then(() => call(env.s, seed.aCodex, name, args));
const STUDIO = { app: "Roblox Studio" };
const messages = () => env.s.db.all<any>("SELECT recipient, body FROM messages ORDER BY rowid");

beforeEach(() => {
  env = makeStudio();
  seed = seedTwoProjects(env.s);
  acts = [];
  minimized = false;
  fail = null;
  closed = 0;
  calm = () => false;
  computer.setCalmWait(40);
  onAct = null;
  const host: WindowHost = {
    apps: async () => [{ exe: "RobloxStudioBeta", title: "My Place - Roblox Studio", name: "Roblox Studio" }, { exe: "mspaint", title: "Untitled - Paint", name: "Paint" }, { exe: "chrome", title: "Bank", name: "Google Chrome" }],
    windows: async () => [{ id: 1, pid: 2, title: "Studio", minimized, x: 100, y: 50, w: 2000, h: 1000 }],
    look: async () => ({ window: 1, title: "Studio", titles: ["Studio"], x: 100, y: 50, w: 2000, h: 1000, scale: 0.5, rect: "100,50,2000,1000", image: "cGlj" }),
    act: async (a) => {
      if (fail) throw new Error(fail);
      acts.push(a);
      onAct?.();
      return { on: "Connect" };
    },
    calm: async () => calm(),
    close: () => void closed++,
  };
  setWindowHost(host);
});
afterEach(() => {
  setWindowHost(null);
  setClientFactory(null);
  env.cleanup();
});

/** Codex asks; you answer in the popup. */
async function agree(answer: "once" | "project" | "deny", app = "Roblox Studio") {
  const asked = codex("computer_ask", { app, why: "Press Connect in the Rojo panel" });
  asked.catch(() => {});
  await tick();
  const { requests } = rpc("computer.state");
  expect(requests).toHaveLength(1);
  rpc("computer.answer", { id: requests[0].id, answer });
  return asked;
}

describe("asking", () => {
  it("nothing works before you agree, and once really is once", async () => {
    await expect(codex("computer_look", STUDIO)).rejects.toThrow(/Ask the user first/);
    expect(await agree("once")).toMatchObject({ allowed: true, app: "Roblox Studio" });
    const pic = await codex("computer_look", STUDIO);
    expect(pic.__mcp_content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    await codex("computer_do", { ...STUDIO, steps: [{ action: "click", x: 500, y: 250 }] });
    expect(acts[0]).toMatchObject({ x: 1100, y: 550, exe: "robloxstudiobeta" }); // the picture is half size and starts at 100,50
    await codex("computer_done");
    await expect(codex("computer_look", STUDIO)).rejects.toThrow(/Ask the user first/);
    expect(rpc("computer.state", { project_id: seed.A.id }).settings.apps).toEqual([{ exe: "robloxstudiobeta", label: "Roblox Studio", choice: "ask" }]);
  });

  it("once also ends after ten minutes", async () => {
    await agree("once");
    env.s.db.run("UPDATE computer_requests SET expires_at = '2020-01-01T00:00:00.000Z'");
    await expect(codex("computer_look", STUDIO)).rejects.toThrow(/Ask the user first/);
  });

  it("agree for this project counts for that app and project only, until you change it", async () => {
    await agree("project");
    await codex("computer_done");
    await codex("computer_look", STUDIO);
    await expect(codex("computer_look", { app: "Paint" })).rejects.toThrow(/Ask the user first/);
    expect(computer.computerSettings(env.s, seed.B.id).apps).toEqual([]);
    rpc("computer.set", { project_id: seed.A.id, exe: "robloxstudiobeta", choice: "deny" });
    await expect(codex("computer_look", STUDIO)).rejects.toThrow(/doesn't want you to use/);
    rpc("computer.set", { project_id: seed.A.id, on: false });
    await expect(codex("computer_ask", { ...STUDIO, why: "x" })).rejects.toThrow(/switched computer control off/);
  });

  it("a Deny or Stop lasts until you write to Codex again, and then you're asked again", async () => {
    const says = (recipient: "codex" | "claude", metadata = {}) => sendMessage(env.s, seed.A.id, { recipient, body: "connect Rojo", metadata }, USER);
    await expect(agree("deny")).rejects.toThrow(/said no/);
    env.s.db.run("UPDATE computer_requests SET answered_at = '2020-01-01T00:00:00.000Z'"); // however long ago
    await expect(codex("computer_ask", { ...STUDIO, why: "x" })).rejects.toThrow(/said no/);
    says("claude");
    says("codex", { scheduled_job: "job" }); // not you
    await expect(codex("computer_ask", { ...STUDIO, why: "x" })).rejects.toThrow(/said no/);
    says("codex");
    expect(await agree("project")).toMatchObject({ allowed: true });
    await codex("computer_look", STUDIO);
    rpc("computer.stop", { project_id: seed.A.id });
    await expect(codex("computer_ask", { ...STUDIO, why: "x" })).rejects.toThrow(/stopped your computer control/);
    await tick();
    says("codex");
    await expect(codex("computer_look", STUDIO)).rejects.toThrow(/Ask the user first/); // although agreed for the project
    expect(await agree("once")).toMatchObject({ allowed: true });
    await codex("computer_done");
    await codex("computer_look", STUDIO); // your choice for the project counts again
  });

  it("Codex hears how to connect Rojo all the way, or that Rojo isn't started", async () => {
    const { note } = await agree("project");
    expect(note).toMatch(/no task/);
    expect(note).not.toMatch(/Rojo/);
    const dir = path.join(env.dir, "rojo");
    fs.mkdirSync(dir);
    setRojo(env.s, seed.A.id, dir);
    expect((await codex("computer_ask", { ...STUDIO, why: "x" })).note).toMatch(/press Start Rojo/);
  });

  it("no means no, unless you change your mind", async () => {
    await expect(agree("deny")).rejects.toThrow(/said no/);
    await expect(codex("computer_ask", { ...STUDIO, why: "please" })).rejects.toThrow(/said no/);
    expect(rpc("computer.state").requests).toEqual([]);
    rpc("computer.set", { project_id: seed.A.id, exe: "robloxstudiobeta", choice: "allow" });
    expect(await codex("computer_ask", { ...STUDIO, why: "x" })).toMatchObject({ allowed: true });
  });

  it("a late answer reaches Codex as a message", async () => {
    const ctx = { projectId: seed.A.id, agentId: "codex" as const, sessionId: seed.aCodexId };
    expect(await computer.askComputer(env.s, ctx, { ...STUDIO, why: "Rojo" }, 5)).toMatchObject({ allowed: false, waiting: true });
    rpc("computer.answer", { id: rpc("computer.state").requests[0].id, answer: "once" });
    expect(messages().at(-1)).toMatchObject({ recipient: "codex", body: expect.stringMatching(/agreed: you may use Roblox Studio/) });
    await codex("computer_look", STUDIO);
  });

  it("Claude can't, and some apps are never used", async () => {
    await expect(Promise.resolve().then(() => call(env.s, seed.aClaude, "computer_ask", { ...STUDIO, why: "x" }))).rejects.toThrow(/for Codex/);
    for (const app of ["chrome", "msedge.exe", "Google Chrome", "powershell", "explorer", "brimtail-studio", "codex", "bitwarden", "discord", "code"])
      await expect(codex("computer_ask", { app, why: "x" }), app).rejects.toThrow();
    expect(rpc("computer.state").requests).toEqual([]);
  });
});

describe("using it", () => {
  it("bad steps are refused before anything happens", async () => {
    await agree("project");
    await expect(codex("computer_do", { ...STUDIO, steps: [{ action: "click", x: 1, y: 1 }] })).rejects.toThrow(/Look first/);
    await codex("computer_look", STUDIO);
    const bad = (st: any, why: RegExp) => expect(codex("computer_do", { ...STUDIO, steps: [{ action: "click", x: 5, y: 5 }, st] }), JSON.stringify(st)).rejects.toThrow(why);
    await bad({ action: "click" }, /needs x and y/);
    await bad({ action: "click", x: 1000, y: 5 }, /outside the picture/);
    for (const k of ["Win+R", "Alt+Tab", "alt+f4", "Alt+P", "Ctrl+Shift+Esc", "ctrl + esc", "Shift+Alt+P"]) await bad({ action: "press", value: k }, /isn't allowed/);
    await bad({ action: "scroll", value: 50 }, /-20/);
    expect(acts).toEqual([]);
  });

  it("the helper's refusals reach Codex in plain words", async () => {
    await agree("project");
    await codex("computer_look", STUDIO);
    for (const [code, why] of [["STOP:Publish to Roblox", /only the user does that/], ["NOTTHERE", /Another window/], ["BUSY", /user is using the mouse/], ["MOVED", /Look again/]] as const) {
      fail = code;
      await expect(codex("computer_do", { ...STUDIO, steps: [{ action: "click", x: 5, y: 5 }] })).rejects.toThrow(why);
    }
  });

  it("waits until your mouse is still, and stops waiting when you press Stop", async () => {
    await agree("project");
    await codex("computer_look", STUDIO);
    computer.setCalmWait(2000);
    const click = { ...STUDIO, steps: [{ action: "click", x: 5, y: 5 }] };
    let left = 3;
    calm = () => (--left ? false : ((fail = null), true));
    fail = "BUSY";
    expect(await codex("computer_do", click)).toBeTruthy();
    expect(acts).toHaveLength(1);
    // You were using that very app: nothing is clicked on an old picture, it gets a new one.
    fail = "BUSYHERE";
    left = 2;
    expect(JSON.stringify(await codex("computer_do", click))).toMatch(/using Roblox Studio themself/);
    expect(acts).toHaveLength(1);
    fail = "BUSY";
    calm = () => (rpc("computer.stop", { project_id: seed.A.id }), false);
    await expect(codex("computer_do", click)).rejects.toThrow(/0 of 1 step/);
    expect(acts).toHaveLength(1);
  });

  for (const [name, stop] of [
    ["your Stop button", () => rpc("computer.stop", { project_id: seed.A.id })],
    ["Pause", () => setPaused(env.s, seed.A.id, true)],
    ["Emergency stop", () => rpc("emergency.stop")],
    ["switching it off", () => rpc("computer.set", { project_id: seed.A.id, on: false })],
  ] as const)
    it(`${name} ends it in the middle of the steps`, async () => {
      await agree("project");
      await codex("computer_look", STUDIO);
      expect(rpc("computer.state").using).toMatchObject({ project_id: seed.A.id, label: "Roblox Studio" });
      onAct = () => void stop();
      await expect(codex("computer_do", { ...STUDIO, steps: Array.from({ length: 5 }, () => ({ action: "click", x: 5, y: 5 })) })).rejects.toThrow(name === "Emergency stop" ? /./ : /Done before that: 1 of 5 step\(s\) \(click on "Connect"\)/);
      expect(acts).toHaveLength(1);
      await expect(codex("computer_look", STUDIO)).rejects.toThrow();
    });

  it("Emergency stop closes open questions, and a restart forgets what was agreed once", async () => {
    const asked = codex("computer_ask", { ...STUDIO, why: "x" });
    asked.catch(() => {});
    await tick();
    rpc("emergency.stop");
    await expect(asked).rejects.toThrow(/closed without an answer/);
    rpc("emergency.resume");
    await agree("once");
    computer.cleanupComputer(env.s);
    await expect(codex("computer_look", STUDIO)).rejects.toThrow(/Ask the user first/);
  });

  it("opens only Studio and Blender, and only files from the project's folder", async () => {
    const launched = vi.fn();
    computer.setLaunch(launched);
    await agree("project");
    expect(await codex("computer_open", STUDIO)).toMatchObject({ already_open: true });
    await expect(codex("computer_open", { ...STUDIO, file: "../secret.rbxl" })).rejects.toThrow();
    expect(launched).not.toHaveBeenCalled();
  });
});

it("Studio minimized: you're told once, the agents hear when it's back", async () => {
  setViewCheckMs(20);
  setClientFactory(() => ({ start: async () => {}, listTools: async () => [{ name: "screen_capture" }, { name: "get_console_output" }], callTool: async () => ({ content: [{ type: "text", text: "ok" }] }), close: () => {}, closed: false, serverInfo: {} }) as any);
  setConfig(env.s, "roblox", { enabled: true });
  setProjectBridge(env.s, seed.A.id, "roblox", true);
  const use = (t: string) => callBridge(env.s, seed.aCodex, `roblox_${t}`, { studio_id: "x" });
  minimized = true;
  await use("get_console_output"); // needs no view
  await expect(use("screen_capture")).rejects.toThrow(/minimized/);
  await expect(use("screen_capture")).rejects.toThrow(/minimized/);
  expect(messages().filter((m) => m.recipient === "user" && /minimized/.test(m.body))).toHaveLength(1);
  expect(env.s.listNotifications().filter((n) => /minimized/.test(n.title))).toHaveLength(1);
  minimized = false;
  await tick(80);
  expect(messages().filter((m) => m.recipient === "codex" && /on the screen again/.test(m.body))).toHaveLength(1);
  await use("screen_capture");
});
