// Abilities: what each agent can really do, learned automatically from what's installed (tools,
// plugins, skills, MCP servers) and from each one's own description (SKILL.md, plugin.json). No
// preferences to set: plans are checked against this evidence, so jobs go to whoever is better placed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ABILITIES, type Ability, type AbilityEvidence, type AgentId } from "@brimtail/shared-types";
import { projectBridges } from "./bridges.js";
import { getDetected, scanInstalled } from "./cliIntrospect.js";
import type { Studio } from "./studio.js";
import { browserAvailable } from "./testBrowser.js";

/** Where the agents keep their settings (~). Tests point this at a scratch folder. */
export const agentHome = () => process.env.BRIMTAIL_AGENT_HOME ?? os.homedir();

/** Words that show an ability, checked against an item's name and its own description. */
const RULES: [Ability, RegExp][] = [
  ["image_generation", /\b(image ?gen\w*|generate (or edit )?(raster |bitmap )?images?|text[- ]to[- ]image|dall-?e|stable diffusion|midjourney|ai-created bitmap)\b/i],
  ["blender", /\bblender\b/i],
  ["3d_modeling", /\b(blender|3d model\w*|meshes|mesh|modell?ing|sculpt\w*|low-poly)\b/i],
  ["animation", /\b(animat\w+|rigging|keyframe\w*)\b/i],
  ["roblox", /\b(roblox\w*|luau|rojo)\b/i],
  ["game_scripting", /\b(roblox\w*|luau|game ?dev\w*|unity|godot|unreal)\b/i],
  ["browser_testing", /\b(playwright|puppeteer|browser(-use)?|chrome)\b/i],
  ["desktop_control", /\b(computer[- ]use|control desktop|desktop apps?)\b/i],
  ["documents", /\b(docx|pdf|pptx|xlsx|spreadsheets?|presentations?|word documents?)\b/i],
  ["design", /\b(design\w*|figma|mockups?)\b/i],
  ["visualization", /\b(visuali[sz]\w*|charts?|dataviz|d3)\b/i],
  ["code_review", /\b(code[- ]review|review[- ](agent|worker|orchestrator)|simplify)\b/i],
  ["research", /\b(research\w*|discovery)\b/i],
  ["planning", /\b(planner|plan[- ](designer|orchestrator)|planning)\b/i],
  ["web_frontend", /\b(frontend|front-end|react|html|css|web apps?)\b/i],
  ["testing", /\b(tests?|testing|verify|playwright|jest)\b/i],
];

/** What the connections Brimtail gives a project let both agents do. */
const BRIDGE_ABILITIES: Record<"blender" | "roblox", Ability[]> = {
  blender: ["blender", "3d_modeling", "animation"],
  roblox: ["roblox", "game_scripting"],
};

// ---- the items' own descriptions ----

function frontmatter(file: string): { name?: string; description?: string } {
  try {
    const txt = fs.readFileSync(file, "utf8").slice(0, 4000);
    const m = /^---\s*([\s\S]*?)\n---/.exec(txt);
    if (!m) return {};
    const get = (k: string) => (new RegExp(`^${k}:\\s*(.*)$`, "m").exec(m[1])?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
    return { name: get("name") || undefined, description: get("description") || undefined };
  } catch {
    return {};
  }
}

/** Finds SKILL.md and plugin.json files (hidden folders like .system included; trash skipped). */
function walk(dir: string, depth: number, out: string[]) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && (e.name === "SKILL.md" || e.name === "plugin.json")) out.push(p);
    else if (e.isDirectory() && depth > 0 && !/^(\.trash|node_modules|\.git|generated_images|sessions|log)$/i.test(e.name)) walk(p, depth - 1, out);
  }
}

let cache: { at: number; home: string; map: Map<string, string> } | null = null;

/** name -> its own description, for everything installed under ~/.claude and ~/.codex (cached 10 minutes). */
export function descriptions(home = agentHome()): Map<string, string> {
  if (cache && cache.home === home && Date.now() - cache.at < 10 * 60_000) return cache.map;
  const map = new Map<string, string>();
  for (const root of [path.join(home, ".claude"), path.join(home, ".codex")]) {
    const files: string[] = [];
    walk(root, 7, files);
    for (const f of files) {
      if (f.endsWith("SKILL.md")) {
        const fm = frontmatter(f);
        const name = fm.name || path.basename(path.dirname(f));
        if (fm.description && !map.has(name)) map.set(name, fm.description);
      } else {
        try {
          const d = JSON.parse(fs.readFileSync(f, "utf8"));
          const name = d.name || path.basename(path.dirname(path.dirname(f)));
          const desc = d.description || d.interface?.shortDescription || d.interface?.longDescription;
          if (name && desc && !map.has(name)) map.set(name, String(desc));
        } catch {}
      }
    }
  }
  cache = { at: Date.now(), home, map };
  return map;
}

/** Looks up an installed item's description by its name as the agent reports it (e.g. "browser@openai-bundled", "anthropic-skills:pdf"). */
function describe(map: Map<string, string>, name: string): string | undefined {
  const base = name.replace(/@.*$/, "").replace(/^.*:/, "").replace(/^mcp__/, "");
  return map.get(name) ?? map.get(base);
}

/** Which abilities this text shows. */
export function abilitiesIn(text: string): Ability[] {
  return RULES.filter(([, re]) => re.test(text)).map(([a]) => a);
}

/**
 * Each agent's abilities with the evidence for each one: what's installed and what it says about
 * itself. Brimtail's own tools (mcp__brimtail-studio__…) are left out: both agents have them.
 * With a project: the Blender and Studio connections you switched on for it count for both, and
 * connections from an agent's own settings don't (runs Brimtail starts leave those out).
 */
export function agentAbilities(s: Studio, home = agentHome(), projectId?: string): Record<AgentId, AbilityEvidence[]> {
  const det = getDetected(s);
  const map = descriptions(home);
  const out = {} as Record<AgentId, AbilityEvidence[]>;
  const bridges = projectId ? projectBridges(s, projectId) : [];
  for (const agent of ["claude", "codex"] as AgentId[]) {
    // What the CLI reported on its last run, plus what's on disk (a run's report can miss built-in skills).
    let disk = { tools: [] as string[], plugins: [] as string[], skills: [] as string[], mcp_servers: [] as string[] };
    try {
      disk = scanInstalled(agent, home);
    } catch {}
    const r = det[agent];
    const u = (x?: string[], y?: string[]) => [...new Set([...(x ?? []), ...(y ?? [])])];
    const d = { tools: u(r?.tools, disk.tools), plugins: u(r?.plugins, disk.plugins), skills: u(r?.skills, disk.skills), mcp_servers: u(r?.mcp_servers, disk.mcp_servers) };
    const found = new Map<Ability, AbilityEvidence["from"]>();
    const add = (kind: AbilityEvidence["from"][number]["kind"], name: string) => {
      if (/brimtail-studio/i.test(name)) return;
      const says = describe(map, name);
      for (const ab of abilitiesIn(`${name.replace(/[_@:.-]+/g, " ")} ${says ?? ""}`)) {
        const list = found.get(ab) ?? [];
        if (list.length < 6) list.push({ kind, name, ...(says ? { says: says.slice(0, 160) } : {}) });
        found.set(ab, list);
      }
    };
    // Checking web pages: Brimtail's own test browser gives it to both. A CLI's browser plugin doesn't count
    // by itself (Codex's can't start a browser from its locked-down shell).
    if (browserAvailable()) found.set("browser_testing", [{ kind: "tool", name: "Brimtail test browser", says: "Opens the project's pages in a private view inside Brimtail: clicks, typing, screenshots, console errors" }]);
    for (const t of d?.tools ?? []) add("tool", t);
    for (const p of d?.plugins ?? []) add("plugin", p);
    for (const k of d?.skills ?? []) add("skill", k);
    if (!projectId) for (const m of d?.mcp_servers ?? []) add("mcp_server", m);
    for (const b of bridges)
      for (const ab of BRIDGE_ABILITIES[b]) found.set(ab, [{ kind: "mcp_server", name: `${b === "blender" ? "Blender" : "Roblox Studio"} through Brimtail` }, ...(found.get(ab) ?? [])]);
    // Apps you connected yourself, with the description you gave them.
    for (const t of s.getSettings().custom_tools ?? [])
      if (t.enabled && t.agents.includes(agent)) {
        map.set(t.name, t.description || map.get(t.name) || "");
        add("mcp_server", t.name);
      }
    out[agent] = ABILITIES.filter((a) => found.has(a)).map((a) => ({ ability: a, from: found.get(a)! }));
  }
  return out;
}

/** Plain words for an ability, for messages and the UI. */
export const ABILITY_WORDS: Record<Ability, string> = {
  image_generation: "image generation",
  "3d_modeling": "3D modelling",
  animation: "animation",
  blender: "Blender",
  roblox: "Roblox Studio",
  game_scripting: "game scripting",
  browser_testing: "browser testing",
  desktop_control: "desktop app control",
  documents: "documents",
  design: "design",
  visualization: "visualisation",
  code_review: "code review",
  research: "research",
  planning: "planning",
  web_frontend: "web front end",
  testing: "testing",
};
