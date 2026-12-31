// The setup checklist of a kind of project: what to switch on and check so the project goes well.
// It belongs to the rule set (you can edit it on the Rules page); each project remembers what you
// ticked off. Where Brimtail can see it for itself, the tick comes by itself. It only suggests: it
// never switches anything on, and you can hide it.
import { json } from "../db.js";
import { forbidden, invalid } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { DEFAULT_SETUP, type SetupItem } from "../setupDefaults.js";
import { getProject, updateProject } from "./projects.js";
import { chain, getRuleSet, projectRuleSetId } from "./ruleSets.js";
import { getPreviewConfig } from "./preview.js";
import { getManagedSettings } from "../managed.js";
import { bridgeConnected, projectBridges, rojoDir, rojoStatus } from "../bridges.js";

export function ownSetup(s: Studio, setId: string): SetupItem[] {
  const r = s.db.get<{ setup: string | null }>("SELECT setup FROM rule_sets WHERE id = ?", setId);
  return r?.setup ? json(r.setup, []) : DEFAULT_SETUP[setId] ?? [];
}

/** Everything a set suggests: its own list, and those of the sets it's built on. */
export function setupFor(s: Studio, setId: string): (SetupItem & { from: string })[] {
  const seen = new Set<string>();
  return chain(s, setId).flatMap((set) => ownSetup(s, set.id).map((x) => ({ ...x, from: set.name }))).filter((x) => !seen.has(x.key) && !!seen.add(x.key));
}

/** Your own list. A line whose title you kept also keeps its automatic tick and its button. */
export function saveSetup(s: Studio, setId: string, items: unknown, a: Actx = USER): SetupItem[] {
  if (a.actor !== "user") throw forbidden("Only the user changes the setup lists");
  getRuleSet(s, setId);
  if (!Array.isArray(items)) throw invalid("The setup list must be a list");
  const before = [...ownSetup(s, setId), ...(DEFAULT_SETUP[setId] ?? [])];
  const used = new Set<string>();
  const next = items.slice(0, 40).flatMap((x: any) => {
    const title = String(x?.title ?? "").trim().slice(0, 160);
    if (!title) return [];
    const old = before.find((o) => o.title.toLowerCase() === title.toLowerCase());
    let key = old?.key ?? `${setId}_${title.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 50)}`;
    for (let n = 2; used.has(key); n++) key = `${key.replace(/~\d+$/, "")}~${n}`;
    used.add(key);
    return [{ key, title, why: String(x?.why ?? "").trim().slice(0, 600), ...(old?.auto ? { auto: old.auto } : {}), ...(old?.page ? { page: old.page } : {}) }];
  });
  s.db.run("UPDATE rule_sets SET setup = ? WHERE id = ?", JSON.stringify(next), setId);
  s.log(a, null, "rules.setup", { type: "rule_set", id: setId }, { items: next.length });
  s.emit({ topic: "team", project_id: null });
  return next;
}

/** Back to the list Brimtail comes with. */
export function resetSetup(s: Studio, setId: string) {
  s.db.run("UPDATE rule_sets SET setup = NULL WHERE id = ?", setId);
  s.emit({ topic: "team", project_id: null });
}

const CHECKS: Record<NonNullable<SetupItem["auto"]>, (s: Studio, projectId: string) => boolean> = {
  folder: (s, p) => !!getProject(s, p).root_path,
  agents: (s, p) => getManagedSettings(s, p).enabled,
  requirements: (s, p) => !!getProject(s, p).requirements?.trim(),
  preview: (s, p) => !!(getPreviewConfig(s, p).command || getPreviewConfig(s, p).url),
  roblox: (s, p) => projectBridges(s, p).includes("roblox"),
  blender: (s, p) => projectBridges(s, p).includes("blender"),
  blender_connected: (s, p) => projectBridges(s, p).includes("blender") && bridgeConnected(s, "blender"),
  rojo_folder: (s, p) => !!rojoDir(s, p),
  rojo_running: (s, p) => {
    const r = rojoStatus(s) as { running: boolean; project_id?: string };
    return r.running && r.project_id === p;
  },
};

interface Kept {
  done: string[];
  hidden: boolean;
}
const kept = (s: Studio, projectId: string): Kept | null => ((getProject(s, projectId).settings as any)?.setup as Kept) ?? null;

export function projectSetup(s: Studio, projectId: string) {
  const k = kept(s, projectId);
  const items = setupFor(s, projectRuleSetId(s, projectId)).map((x) => {
    const auto = x.auto && CHECKS[x.auto] ? CHECKS[x.auto](s, projectId) : null;
    return { ...x, auto: auto !== null, done: auto || !!k?.done?.includes(x.key) };
  });
  // Projects from before this list: tucked away until you open it.
  return { items, hidden: k?.hidden ?? true };
}

export function setProjectSetup(s: Studio, projectId: string, patch: { key?: string; done?: boolean; hidden?: boolean }) {
  const k = kept(s, projectId) ?? { done: [], hidden: true };
  const done = patch.key ? [...k.done.filter((x) => x !== patch.key), ...(patch.done ? [String(patch.key).slice(0, 120)] : [])] : k.done;
  updateProject(s, projectId, { settings: { ...((getProject(s, projectId).settings as any) ?? {}), setup: { done, hidden: patch.hidden ?? k.hidden } } }, USER);
  return projectSetup(s, projectId);
}
