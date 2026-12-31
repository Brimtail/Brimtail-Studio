// The setup checklist: what each kind of project suggests, your own kinds, and what you ticked off.
import { afterEach, beforeEach, expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { setConfig, setProjectBridge } from "../src/bridges.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
const rpc = (m: string, p: any = {}) => ADMIN[m](env.s, p) as any;
beforeEach(() => void (env = makeStudio()));
afterEach(() => env.cleanup());
const item = (st: any, key: string) => st.items.find((x: any) => x.key === key);

it("a Roblox project lists the shared steps and its own, and ticks what Brimtail can see", () => {
  const p = rpc("projects.create", { name: "Obby", rule_set_id: "rs_roblox" });
  let st = rpc("setup.get", { project_id: p.id });
  expect(st.hidden).toBe(false);
  expect(st.items.map((x: any) => x.key)).toEqual(expect.arrayContaining(["folder", "agents", "rbx_save", "rbx_api", "rbx_rojo_connect"]));
  expect(item(st, "rbx_bridge")).toMatchObject({ auto: true, done: false });
  setConfig(env.s, "roblox", { enabled: true });
  setProjectBridge(env.s, p.id, "roblox", true);
  st = rpc("setup.set", { project_id: p.id, key: "rbx_save", done: true });
  expect([item(st, "rbx_bridge").done, item(st, "rbx_save").done, item(st, "rbx_api").done]).toEqual([true, true, false]);
  expect(item(rpc("setup.set", { project_id: p.id, key: "rbx_save", done: false }), "rbx_save").done).toBe(false);
  expect(rpc("setup.set", { project_id: p.id, hidden: true }).hidden).toBe(true);
});

it("every built-in kind has a list, and other project settings survive a tick", () => {
  for (const r of rpc("rules.list")) expect(r.setup.length, r.name).toBeGreaterThan(2);
  const p = rpc("projects.create", { name: "Site", rule_set_id: "rs_web" });
  rpc("computer.set", { project_id: p.id, on: false });
  rpc("setup.set", { project_id: p.id, key: "web_node", done: true });
  expect(rpc("computer.state", { project_id: p.id }).settings.on).toBe(false);
});

it("your own kind comes with its project, or not at all", () => {
  const own = { name: "YouTube video", sections: [{ title: "Style", body: "- Short" }], setup: [{ title: "Choose the music" }, { title: "Choose the music", why: "again" }, { title: " " }] };
  const sets = rpc("rules.list").length;
  expect(() => rpc("projects.create", { name: "", own })).toThrow();
  expect(rpc("rules.list")).toHaveLength(sets);
  const p = rpc("projects.create", { name: "Video 1", own });
  const st = rpc("setup.get", { project_id: p.id });
  expect(st.items.filter((x: any) => x.title === "Choose the music")).toHaveLength(2);
  expect(new Set(st.items.map((x: any) => x.key)).size).toBe(st.items.length);
  expect(rpc("rules.project", { project_id: p.id }).text).toContain("Short");
});

it("editing a built-in list keeps the automatic ticks, and Reset brings it back", () => {
  const before = rpc("rules.get", { id: "rs_roblox" }).setup;
  const saved = rpc("rules.setup_save", { id: "rs_roblox", items: [{ title: before[2].title, why: "mine" }, { title: "Pick a theme" }] });
  expect(saved).toMatchObject([{ key: "rbx_bridge", auto: "roblox", why: "mine" }, { title: "Pick a theme" }]);
  rpc("rules.reset", { id: "rs_roblox" });
  expect(rpc("rules.get", { id: "rs_roblox" }).setup).toEqual(before);
});

it("a kind is edited in one go, and the original can come back", () => {
  const before = rpc("rules.get", { id: "rs_web" });
  const edit = { id: "rs_web", name: "My websites", sections: [...before.sections, { key: "", title: "Colours", body: "- Dark" }], setup: [{ title: before.setup[0].title, why: "mine" }] };
  // One part is wrong: nothing is saved.
  expect(() => rpc("rules.save_kind", { ...edit, setup: "x" })).toThrow();
  expect(rpc("rules.get", { id: "rs_web" }).name).toBe(before.name);
  rpc("rules.save_kind", edit);
  const after = rpc("rules.get", { id: "rs_web" });
  expect(after).toMatchObject({ name: "My websites", description: before.description, parent_id: before.parent_id });
  expect(after.sections.slice(0, -1)).toEqual(before.sections);
  expect(after.setup).toEqual([{ ...before.setup[0], why: "mine" }]);
  rpc("rules.reset", { id: "rs_web" });
  expect(rpc("rules.get", { id: "rs_web" })).toMatchObject({ name: before.name, sections: before.sections, setup: before.setup });
});
