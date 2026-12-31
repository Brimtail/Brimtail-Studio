// Your own side menu and profile, light-theme accents, playbook
// suggestions, the library choice for new projects, the check for a newer Brimtail, and the Terminal.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import * as lib from "../src/domains/library.js";
import * as pb from "../src/domains/playbooks.js";
import * as upd from "../src/domains/appUpdates.js";
import { terminalKill, terminalRun, terminalRunning } from "../src/domains/workspace.js";
import { accentFor, onWhite } from "../../../apps/desktop/src/lib/accent.js";
import { DEFAULT_SECTIONS, movePage, moveSection, nudgePage, removeSection, sectionsOf } from "../../../apps/desktop/src/lib/sidebar.js";
import { call, expectCode, makeStudio, seedTwoProjects } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());
const admin = (m: string, p: any = {}) => (ADMIN as any)[m](env.s, p);
const pagesOf = (l: { pages: string[] }[]) => l.flatMap((s) => s.pages);

describe("your own side menu", () => {
  it("moves pages and sections and never loses or doubles a page", () => {
    const all = [...pagesOf(DEFAULT_SECTIONS)].sort();
    let l = movePage(DEFAULT_SECTIONS, "canvas", "Workspace", "team");
    expect(l[0].pages).toEqual(["overview", "live", "preview", "chat", "canvas", "team", "tasks"]);
    l = movePage(l, "canvas", "Workspace", null);
    expect(l[0].pages.at(-1)).toBe("canvas");
    expect(movePage(l, "canvas", "nowhere", null)).toBe(l);
    l = nudgePage(l, "canvas", 1); // off the end: into the next section
    expect(l[1].pages[0]).toBe("canvas");
    l = nudgePage(l, "canvas", 1);
    expect(l[1].pages.slice(0, 2)).toEqual(["memory", "canvas"]);
    l = nudgePage(nudgePage(l, "canvas", -1), "canvas", -1);
    expect(l[0].pages.at(-1)).toBe("canvas");
    l = moveSection(l, "System", -1);
    expect(l.map((s) => s.id)).toEqual(["Workspace", "Knowledge", "Agents", "System", "Project"]);
    l = removeSection(removeSection(l, "Workspace"), "Agents");
    expect(l.map((s) => s.id)).toEqual(["Knowledge", "System", "Project"]);
    expect(l[0].pages[0]).toBe("overview");
    expect([...pagesOf(l)].sort()).toEqual(all);
    expect(removeSection([l[0]], l[0].id)).toHaveLength(1);
  });

  it("gives new pages a place, drops unknown ones, and keeps Settings reachable", () => {
    const s = env.s.updateSettings({
      sidebar: { sections: [{ id: "mine", title: "  ", pages: ["chat", "chat", "gone", "../x" as any] }, { id: "mine", title: "twice", pages: [] }], hidden: ["settings", "terminal"] },
    }).sidebar;
    expect(s).toEqual({ sections: [{ id: "mine", title: "Section", pages: ["chat", "gone"] }], hidden: ["terminal"] });
    const l = sectionsOf(s);
    expect(l[0].pages[0]).toBe("chat");
    expect([...pagesOf(l)].sort()).toEqual([...pagesOf(DEFAULT_SECTIONS)].sort());
    expect(sectionsOf({ sections: [], hidden: [] })).toBe(DEFAULT_SECTIONS);
    expect(sectionsOf(undefined)).toBe(DEFAULT_SECTIONS);
  });
});

describe("your profile", () => {
  it("keeps a name and a small picture, refuses anything else, and agents don't get it", () => {
    const picture = "data:image/webp;base64,AAAA";
    expect(env.s.updateSettings({ profile: { name: "  Bing   Bong ", picture } }).profile).toEqual({ name: "Bing Bong", picture });
    for (const bad of ["https://example.com/a.png", "data:image/svg+xml;base64,AAAA", `data:image/png;base64,${"A".repeat(200_001)}`])
      expectCode(() => env.s.updateSettings({ profile: { name: "x", picture: bad } }), "invalid");
    expect(env.s.getSettings().profile.name).toBe("Bing Bong");
    const seed = seedTwoProjects(env.s);
    for (const tool of ["session_whoami", "project_get_context"]) expect(JSON.stringify(call(env.s, seed.aClaude, tool, {}))).not.toContain("Bing Bong");
  });
});

describe("accent colours", () => {
  it("are untouched on dark and readable on light, keeping their hue", () => {
    for (const c of ["#8b7cf6", "#7c6cf0", "#60a5fa", "#34d399", "#f472b6", "#fb923c", "#f87171", "#a3a3a3", "#ffffff", "#ff0"]) {
      expect(accentFor(c, "dark")).toBe(c);
      expect(onWhite(accentFor(c, "light"))).toBeGreaterThanOrEqual(4.5);
    }
    expect(accentFor("#123456", "light")).toBe("#123456");
    const g = accentFor("#a3a3a3", "light");
    expect(g.slice(1, 3)).toBe(g.slice(5, 7)); // grey stays grey
  });
});

describe("playbooks suggested for every project", () => {
  const save = (seed: any, title = "Small website", steps = ["Plan", "Build"]) => call(env.s, seed.aCodex, "playbook_save", { title, steps });

  it("waits for you; a yes shares it with every project", () => {
    const seed = seedTwoProjects(env.s);
    const p = save(seed);
    expectCode(() => call(env.s, seed.bClaude, "playbook_suggest", { playbook_id: p.id, why: "x" }), "not_found"); // another project's
    call(env.s, seed.aCodex, "playbook_suggest", { playbook_id: p.id, why: "Any site can use it" });
    expectCode(() => call(env.s, seed.aClaude, "playbook_suggest", { playbook_id: p.id, why: "me too" }), "conflict");
    expect(call(env.s, seed.bClaude, "playbook_list", {}).playbooks ?? call(env.s, seed.bClaude, "playbook_list", {})).toHaveLength(0);
    const [o] = admin("playbooks.offers");
    expect(o).toMatchObject({ offered_by: "codex", why: "Any site can use it", replaces: false, playbook: { title: "Small website", version: 1 } });
    expectCode(() => pb.decidePlaybookOffer(env.s, o.id, true, 1, { actor: "codex", sessionId: null }), "forbidden");
    // It changed while you were reading: look again.
    call(env.s, seed.aCodex, "playbook_save", { playbook_id: p.id, title: "Small website", steps: ["Other"] });
    expectCode(() => admin("playbooks.decide", { id: o.id, approve: true, version: 1 }), "conflict");
    expect(admin("playbooks.decide", { id: o.id, approve: true, version: 2 }).status).toBe("approved");
    expect(admin("playbooks.offers")).toHaveLength(0);
    const inB = pb.listPlaybooks(env.s, seed.B.id);
    expect(inB).toMatchObject([{ scope: "library", title: "Small website", steps: ["Other"] }]);
    expectCode(() => admin("playbooks.decide", { id: o.id, approve: false, version: 2 }), "conflict");
    expectCode(() => call(env.s, seed.bClaude, "playbook_suggest", { playbook_id: inB[0].id, why: "x" }), "invalid");
  });

  it("a no stays a no until it's really improved; sharing it yourself settles the suggestion", () => {
    const seed = seedTwoProjects(env.s);
    const p = save(seed);
    call(env.s, seed.aCodex, "playbook_suggest", { playbook_id: p.id, why: "useful" });
    admin("playbooks.decide", { id: admin("playbooks.offers")[0].id, approve: false, version: 1 });
    expect(pb.listPlaybooks(env.s, seed.B.id)).toHaveLength(0);
    expectCode(() => call(env.s, seed.aCodex, "playbook_suggest", { playbook_id: p.id, why: "please" }), "conflict");
    call(env.s, seed.aCodex, "playbook_save", { playbook_id: p.id, title: "Small website", steps: ["Better"] });
    call(env.s, seed.aCodex, "playbook_suggest", { playbook_id: p.id, why: "better now" });
    admin("playbooks.publish", { project_id: seed.A.id, id: p.id });
    expect(admin("playbooks.offers")).toHaveLength(0);
  });
});

describe("a new project's shared library", () => {
  it("is off unless you choose it, and a wrong choice makes no project", () => {
    expect(lib.getAccess(env.s, admin("projects.create", { name: "One" }).id)).toBe("off");
    expect(lib.getAccess(env.s, admin("projects.create", { name: "Two", library: "read" }).id)).toBe("read");
    expect(lib.getAccess(env.s, admin("projects.create", { name: "Three", library: "contribute", own: { name: "Mine", sections: [], setup: [] } }).id)).toBe("contribute");
    const before = admin("projects.list").length;
    expectCode(() => admin("projects.create", { name: "Four", library: "everything" }), "invalid");
    expect(admin("projects.list")).toHaveLength(before);
  });
});

describe("a newer Brimtail Studio", () => {
  afterEach(() => upd.useRepo(upd.GITHUB_REPO));
  it("does nothing without a GitHub page", async () => {
    upd.useRepo("");
    let asked = 0;
    const u = await upd.checkAppUpdate(env.s, async () => (asked++, null));
    expect(u).toMatchObject({ repo: null, available: false });
    expect(asked).toBe(0);
    expectCode(() => upd.openAppPage(undefined, () => {}), "invalid");
    upd.useRepo("evil/../../x");
    expect(upd.appUpdate().repo).toBeNull();
  });
  it("tells you once per version, and opens only its own page", async () => {
    upd.useRepo("someone/brimtail-studio");
    const opened: string[] = [];
    await upd.checkAppUpdate(env.s, async () => null); // offline
    expect(upd.appUpdate()).toMatchObject({ available: false, checked_at: null });
    await upd.checkAppUpdate(env.s, async () => ({ version: upd.APP_VERSION, page: "x" }));
    expect(upd.appUpdate().available).toBe(false);
    upd.openAppPage(undefined, (u) => opened.push(u));
    const page = "https://github.com/someone/brimtail-studio/releases/tag/v9.0.0";
    for (let i = 0; i < 2; i++) await upd.checkAppUpdate(env.s, async () => ({ version: "9.0.0", page }));
    upd.openAppPage(undefined, (u) => opened.push(u));
    expect(opened).toEqual(["https://github.com/someone/brimtail-studio", page]);
    expect(env.s.db.all("SELECT 1 FROM notifications WHERE title = 'Brimtail Studio 9.0.0 is out'")).toHaveLength(1);
    expectCode(() => upd.openAppPage({ actor: "claude", sessionId: null }, () => {}), "forbidden");
  });
  it("has the same version number as the installer", () => {
    const conf = JSON.parse(fs.readFileSync(new URL("../../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    expect(upd.APP_VERSION).toBe(conf.version);
  });
});

describe.runIf(process.platform === "win32")("Terminal", () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-term-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const watch = () => {
    let text = "";
    const ends: any[] = [];
    env.s.events.on("event", (e: any) => e.topic === "terminal" && (e.data.exit === undefined ? (text += e.data.text) : ends.push(e.data)));
    return { text: () => text, end: async () => { while (!ends.length) await new Promise((r) => setTimeout(r, 50)); return ends[0]; } };
  };

  it("runs in the project's folder and shows letters like é right", async () => {
    const p = admin("projects.create", { name: "T", root_path: dir });
    const w = watch();
    const { id } = terminalRun(env.s, p.id, 'Write-Output "h\u00e9llo \u2713"; (Get-Location).Path');
    expect(terminalRunning(p.id)).toBe(id);
    expect(await w.end()).toMatchObject({ exit: 0 });
    expect(w.text()).toContain("h\u00e9llo \u2713");
    expect(w.text()).toContain(path.basename(dir));
    expect(terminalRunning(p.id)).toBeNull();
    expectCode(() => terminalRun(env.s, p.id, "dir", { actor: "codex", sessionId: null }), "invalid");
  }, 30_000);

  it("Stop also ends what the command started", async () => {
    const p = admin("projects.create", { name: "T", root_path: dir });
    const w = watch();
    fs.writeFileSync(path.join(dir, "beat.mjs"), "import fs from 'node:fs'; setInterval(() => fs.writeFileSync('beat', String(Date.now())), 50);");
    const { id } = terminalRun(env.s, p.id, "node beat.mjs");
    const beat = path.join(dir, "beat");
    while (!fs.existsSync(beat)) await new Promise((r) => setTimeout(r, 50));
    terminalKill(id);
    expect((await w.end()).stopped).toBe("user");
    await new Promise((r) => setTimeout(r, 300));
    const last = fs.readFileSync(beat, "utf8");
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.readFileSync(beat, "utf8")).toBe(last);
  }, 30_000);
});
