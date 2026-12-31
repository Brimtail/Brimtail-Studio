// The skill library. Skills live in Brimtail instead of being installed into Claude Code or Codex
// (each CLI loads the description of every installed skill into every session, so hundreds of
// skills would cost usage on every wake-up). Brimtail:
//   - imports skills from a folder you point it at (any SKILL.md it finds, e.g. downloaded repos),
//     copies each into its own library and checks every script inside for risks, once;
//   - turns on per project only the skills that fit (you choose, with suggestions from the
//     project's rule set and description) and places just those in the project's folder, where the
//     CLIs pick them up (.claude/skills for Claude, .agents/skills and .codex/skills for Codex);
//   - gives the agents a short index for planning and lets them read any other skill on demand.
// Only plain skills are imported. Plugins with hooks or MCP servers aren't: those run code on their
// own and need checking and installing by hand.
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "@brimtail/shared-types";
import { agentHome } from "../abilities.js";
import { scanInstalled } from "../cliIntrospect.js";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import type { Studio } from "../studio.js";
import { getProject } from "./projects.js";
import { overlap, words } from "../textSim.js";
import { SCAN_VERSION, SKIP_DIRS, scanSkill, skillFiles, type Risk } from "../skillScan.js";
import { allowedSites } from "../sites.js";

export interface Skill {
  id: string;
  name: string;
  description: string;
  agents: "claude" | "codex" | "both";
  source: string;
  folder: string;
  files: number;
  size: number;
  risks: Risk[];
  /** Websites its scripts and commands contact. */
  sites: string[];
  /** Claude's safety report, if you asked for one. */
  report?: string | null;
  /** When you looked at its warnings and allowed it. */
  reviewed_at: string | null;
  /** Has serious warnings you haven't looked at: nobody can use it yet. */
  locked: boolean;
  added_at: string;
  updated_at: string;
}

const MAX_SKILL_BYTES = 25 * 1024 * 1024;
/** Example skills made for a repo's own tests aren't skills to use. */
const TEST_DIRS = /^(tests?|__tests__|fixtures?|testdata|test[-_](fixtures|data|skills))$/i;
/** At most this many skills turned on by the agents per project (each adds a line to every session). */
export const AGENT_SKILL_LIMIT = 12;

function frontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const get = (k: string) => {
    const r = new RegExp(`^${k}:\\s*(.*)$`, "mi").exec(m[1]);
    if (!r) return undefined;
    let v = r[1].trim();
    if (v === ">" || v === "|" || v === ">-" || v === "|-") {
      // folded block: the indented lines after it
      const after = m[1].slice(m[1].indexOf(r[0]) + r[0].length).split(/\r?\n/);
      v = after.filter((l, i) => i > 0 && /^\s+\S/.test(l)).slice(0, 8).map((l) => l.trim()).join(" ");
    }
    return v.replace(/^["']|["']$/g, "");
  };
  return { name: get("name"), description: get("description") };
}

function walk(dir: string, depth: number, out: { dir: string; test: boolean }[], test = false) {
  if (depth > 9) return;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((e) => e.isFile() && e.name.toLowerCase() === "skill.md")) out.push({ dir, test });
  for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), depth + 1, out, test || TEST_DIRS.test(e.name));
}

const safe = (x: string) => x.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "skill";
const rowToSkill = ({ hash: _h, scan_version: _v, ...r }: any): Skill => {
  const risks: Risk[] = json(r.risks, []);
  return { ...r, risks, sites: json(r.sites, []), reviewed_at: r.reviewed_at ?? null, locked: !r.reviewed_at && risks.some((x) => x.danger) };
};

export function libraryDir(s: Studio) {
  return path.join(s.dataDir, "skills");
}

/**
 * Imports every skill (a folder with a SKILL.md) found under `folder`. Re-importing updates the
 * library copy. Returns what was added, updated and skipped.
 */
export function importSkills(s: Studio, folder: string, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user adds skills to the library");
  if (!folder || !path.isAbsolute(folder) || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw invalid("Choose an existing folder (full path)");
  const root = path.resolve(folder);
  const all: { dir: string; test: boolean }[] = [];
  walk(root, 0, all);
  const found = all.filter((x) => !x.test).map((x) => x.dir);
  const sites = allowedSites(s);
  const nameOf = (dir: string) => {
    const md = fs.readdirSync(dir).find((f) => f.toLowerCase() === "skill.md")!;
    const fm = frontmatter(fs.readFileSync(path.join(dir, md), "utf8"));
    const rel = path.relative(root, dir).split(path.sep);
    return { fm, name: (fm.name || path.basename(dir)).trim().slice(0, 80), source: rel[0] && rel.length > 1 ? rel[0] : path.basename(root) };
  };
  const kept = new Set<string>();
  const added: string[] = [];
  const updated: string[] = [];
  const skipped: { folder: string; why: string }[] = [];
  for (const dir of found) {
    try {
      const { fm, name, source } = nameOf(dir);
      const st = skillFiles(dir);
      if (st.size > MAX_SKILL_BYTES) {
        skipped.push({ folder: path.relative(root, dir), why: "bigger than 25 MB" });
        continue;
      }
      kept.add(`${source}\n${name}`);
      const lower = `${source}/${dir}`.toLowerCase();
      const agents: Skill["agents"] = /openai|codex/.test(lower) && !/claude|anthropic/.test(lower) ? "codex" : /claude-plugins|claude-code/.test(lower) ? "claude" : "both";
      const cur = s.db.get<any>("SELECT id, hash FROM skills WHERE name = ? AND source = ?", name, source);
      const id = cur?.id ?? newId("skl");
      const dest = path.join(libraryDir(s), `${safe(source)}__${safe(name)}__${id.slice(-6)}`);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest, { recursive: true });
      fs.cpSync(dir, dest, { recursive: true, filter: (src) => !SKIP_DIRS.has(path.basename(src)) });
      const scan = scanSkill(dest, sites);
      const t = now();
      if (cur) {
        s.db.run("UPDATE skills SET description = ?, agents = ?, folder = ?, files = ?, size = ?, updated_at = ? WHERE id = ?", (fm.description ?? "").slice(0, 1000), agents, dest, st.files, st.size, t, id);
      } else
        s.db.run(
          "INSERT INTO skills (id, name, description, agents, source, folder, files, size, added_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
          id, name, (fm.description ?? "").slice(0, 1000), agents, source, dest, st.files, st.size, t, t,
        );
      saveScan(s, id, scan, cur?.hash ?? "");
      (cur ? updated : added).push(name);
    } catch (e: any) {
      skipped.push({ folder: path.relative(root, dir), why: String(e?.message ?? e).slice(0, 200) });
    }
  }
  // Test examples that got in before Brimtail skipped them.
  let removed = 0;
  for (const x of all.filter((y) => y.test)) {
    try {
      const { name, source } = nameOf(x.dir);
      if (kept.has(`${source}\n${name}`)) continue;
      const r = s.db.get<{ id: string }>("SELECT id FROM skills WHERE name = ? AND source = ?", name, source);
      if (r) deleteSkill(s, r.id), removed++;
    } catch {}
  }
  // Updated skills reach the projects they're on (and one with new warnings is taken out until you look).
  for (const pr of s.db.all<{ project_id: string }>("SELECT DISTINCT project_id FROM project_skills"))
    try {
      deploy(s, pr.project_id);
    } catch {}
  s.log({ actor: "user", sessionId: null }, null, "skills.import", { type: "skills", id: root }, { added: added.length, updated: updated.length, skipped: skipped.length });
  s.emit({ topic: "integrations", project_id: null });
  return { found: found.length, added: added.length, updated: updated.length, removed, skipped, total: (s.db.get<{ n: number }>("SELECT COUNT(*) n FROM skills")?.n ?? 0) };
}

/** Stores a check's result. Your OK for a skill's warnings lasts until its files change. */
function saveScan(s: Studio, id: string, scan: ReturnType<typeof scanSkill>, before: string) {
  s.db.run(
    `UPDATE skills SET risks = ?, sites = ?, hash = ?, scan_version = ?${before && before !== scan.hash ? ", reviewed_at = NULL" : ""} WHERE id = ?`,
    JSON.stringify(scan.risks),
    JSON.stringify(scan.sites),
    scan.hash,
    SCAN_VERSION,
    id,
  );
}

/**
 * Checks skills that had an older check (after Brimtail's check improved), a few at a time so the app
 * stays responsive. Until its new check is done, a skill can't be turned on by an agent.
 */
export async function rescanSkills(s: Studio, stopped: () => boolean = () => false): Promise<number> {
  let n = 0;
  const sites = allowedSites(s);
  const ids = s.db.all<{ id: string }>("SELECT id FROM skills WHERE scan_version < ?", SCAN_VERSION).map((r) => r.id);
  for (const id of ids) {
    if (stopped()) return n;
    const r = s.db.get<{ folder: string; hash: string }>("SELECT folder, hash FROM skills WHERE id = ?", id);
    if (!r) continue;
    try {
      saveScan(s, id, scanSkill(r.folder, sites), r.hash);
      n++;
    } catch {
      // its files are gone: left as it is (it can't be placed or read either)
    }
    if (n % 10 === 0) await new Promise((ok) => setImmediate(ok));
  }
  if (n) s.emit({ topic: "integrations", project_id: null });
  return n;
}

// ---------------- search ----------------

const FILLER = new Set(["the", "and", "for", "with", "that", "this", "to", "of", "in", "on", "an", "is", "it", "my", "how", "use", "using", "make", "skill", "skills", "or", "from", "need", "want"]);
/** Its own word splitter: short words count ("ui", "3d"), - and _ split words, plurals match. */
const tokens = (t: string) => [...new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !FILLER.has(w)))].map((w) => (w.length > 3 ? w.replace(/(?<!s)s$/, "") : w));
/** 1 for the same word, a little less when one starts with the other (datastore / datastoreservice). */
const near = (q: string, w: string) => (q === w ? 1 : Math.min(q.length, w.length) >= 4 && Math.min(q.length, w.length) * 2 >= Math.max(q.length, w.length) && (w.startsWith(q) || q.startsWith(w)) ? 0.8 : 0);
const best = (q: string, ws: string[]) => ws.reduce((m, w) => Math.max(m, near(q, w)), 0);

/** What the safety check found, for the agent that wants the skill (and to tell you). */
export const whyLocked = (k: Skill) => k.risks.filter((r) => r.danger).map((r) => `${r.file}: ${r.what}`).slice(0, 8);

/** Skills this agent already has itself, outside Brimtail's library (Codex keeps its built-in ones, such as imagegen, in .system). */
export function hasOwnSkill(agent: AgentId, name: string): boolean {
  return scanInstalled(agent, agentHome()).skills.some((x) => x.toLowerCase() === name.trim().toLowerCase());
}

/** A flagged skill an agent wanted: noted for the Skills page (once a day per skill), never a question. */
export function noteWanted(s: Studio, projectId: string, k: Skill, agent: AgentId, why: string) {
  const day = new Date(Date.now() - 86_400_000).toISOString();
  if (s.db.get("SELECT 1 FROM activity_logs WHERE project_id = ? AND action = 'skills.wanted' AND target_id = ? AND created_at > ?", projectId, k.id, day)) return;
  s.log({ actor: agent, sessionId: null }, projectId, "skills.wanted", { type: "skill", id: k.id }, { name: k.name, why: why.slice(0, 500) });
  s.emit({ topic: "integrations", project_id: projectId });
}

/**
 * Skills made for one special field. They're only wanted when the search (or the project) is about that
 * field: "test a web page" must not bring up hacking guides or Blender just because they say "web".
 */
const FIELDS: { ask: RegExp; is: RegExp; inText?: RegExp }[] = [
  {
    ask: /secur|hack|exploit|vulnerab|pentest|ctf|osint|bug ?bount|attack|malware|audit|reverse.?eng|recon|fuzz/i,
    is: /bughunter|osint|ctf|pentest|trailofbits|reverse-engineering|\bhunt\b|exploit|recon\b|attack|malware|vulnerab/i,
    inText: /vulnerabilit|exploit|attacker|penetration test|bug bount|malware/i,
  },
  { ask: /blender|3d|model|mesh|render/i, is: /blender/i },
  { ask: /godot/i, is: /godot/i },
  { ask: /unreal|\bue[45]?\b/i, is: /unreal/i },
  { ask: /roblox|luau|rojo/i, is: /roblox/i },
  { ask: /minecraft/i, is: /minecraft/i },
  { ask: /unity/i, is: /\bunity\b/i },
  { ask: /web3|contract|crypto|blockchain|solidity|defi|nft/i, is: /web3|solidity|blockchain|defi|smart-contract/i, inText: /smart contract/i },
  { ask: /research|paper|train|fine.?tun|\bml\b|machine learning|llm|language model|dataset/i, is: /ai-research|huggingface/i },
  { ask: /market|seo|sales|ads?\b|email|copy|launch|growth/i, is: /marketing/i },
  { ask: /video|ffmpeg|audio|clip|anim|movie|record/i, is: /ffmpeg|hyperframes|claude-video|animated-shorts/i },
  { ask: /payment|stripe|billing|checkout|subscri/i, is: /stripe/i },
];
/** Words that mean the same kind of work, so everyday searches find the general skills. */
const ALSO: [RegExp, string[]][] = [
  [/\b(html|css|web ?pages?|websites?|web ?apps?|web|browser|front ?end|landing)\b/i, ["frontend", "web", "webapp", "ui"]],
  [/\b(js|javascript|typescript|ts)\b/i, ["javascript", "typescript"]],
  [/\b(tests?|testing|tdd|qa)\b/i, ["testing", "test", "tdd"]],
  [/\b(bugs?|debug(ging)?|broken|crash(es)?)\b/i, ["debugging"]],
];

function rankSkills(rows: Skill[], query: string, about = ""): Skill[] {
  const q = tokens(query);
  const flat = query.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!q.length) return rows.filter((r) => flat && `${r.name}${r.source}`.toLowerCase().replace(/[^a-z0-9]+/g, "").includes(flat));
  // "data store" also finds "datastore".
  const pairs = q.slice(1).map((w, i) => q[i] + w);
  const extra = [...new Set(ALSO.filter(([re]) => re.test(query)).flatMap(([, ws]) => ws))].filter((w) => !q.includes(w));
  const outside = FIELDS.filter((f) => !f.ask.test(query) && !f.ask.test(about) && !f.is.test(query));
  const isOff = (r: Skill) => outside.some((f) => f.is.test(`${r.name} ${r.source}`) || !!f.inText?.test(r.description));
  const parts = rows.map((r) => ({ r, name: tokens(r.name), text: tokens(r.description), src: tokens(r.source), off: isOff(r) }));
  // A word only a special field uses ("datastore") is itself a request for that field.
  const special = q.filter((w) => !parts.some((p) => !p.off && (best(w, p.name) || best(w, p.text))));
  // A word half the library uses ("game", "use") says little; a rare one says a lot.
  const weight = new Map(
    q.map((w) => {
      const n = parts.filter((p) => best(w, p.name) || best(w, p.text)).length;
      return [w, 0.5 + 0.5 * (1 - Math.log(1 + n) / Math.log(2 + parts.length))] as const;
    }),
  );
  return parts
    .map(({ r, name, text, src, off }) => {
      let hit = 0;
      let sc = 0;
      for (const w of q) {
        const v = Math.max(best(w, name) * 3, best(w, text), best(w, src) * 0.6);
        if (v) hit++;
        sc += v * weight.get(w)!;
      }
      for (const w of extra) {
        const inName = best(w, name);
        hit += inName ? 1 : best(w, text) ? 0.5 : 0;
        sc += Math.max(inName * 1.5, best(w, text) * 0.4);
      }
      hit = Math.min(hit, q.length);
      for (const w of pairs) {
        const v = Math.max(best(w, name) * 3, best(w, text));
        if (v) (hit = Math.min(q.length, hit + 2)), (sc += v * 2);
      }
      if (flat.length >= 4 && r.name.toLowerCase().replace(/[^a-z0-9]+/g, "").includes(flat)) sc += 4;
      return { r, sc: (sc + (hit / q.length) * 4) * (off && !special.some((w) => best(w, name) || best(w, text)) ? 0.3 : 1), hit };
    })
    .filter((x) => x.hit >= Math.ceil(q.length / 2))
    .sort((a, b) => b.sc - a.sc || a.r.name.localeCompare(b.r.name))
    .map((x) => x.r);
}

/** What a project is about, in a few words (its name, description and rule set). */
function projectTopic(s: Studio, projectId: string) {
  const p = s.db.get<any>("SELECT p.name, p.description, r.name AS rules FROM projects p LEFT JOIN rule_sets r ON r.id = p.rule_set_id WHERE p.id = ?", projectId);
  return p ? `${p.name} ${p.description ?? ""} ${p.rules ?? ""}` : "";
}

export function listSkills(s: Studio, opts: { query?: string; projectId?: string } = {}) {
  const on = new Map(opts.projectId ? s.db.all<any>("SELECT skill_id, added_by, why, added_at FROM project_skills WHERE project_id = ?", opts.projectId).map((r) => [r.skill_id, r]) : []);
  const helped = new Map(s.db.all<any>("SELECT skill_id, SUM(helped) yes, SUM(1 - helped) no FROM skill_feedback GROUP BY skill_id").map((r) => [r.skill_id, r]));
  const wanted = new Map(opts.projectId ? s.db.all<any>("SELECT target_id, actor, details FROM activity_logs WHERE project_id = ? AND action = 'skills.wanted' ORDER BY created_at", opts.projectId).map((r) => [r.target_id, r]) : []);
  let rows = s.db.all<any>("SELECT * FROM skills ORDER BY source, name").map(rowToSkill);
  if (opts.query?.trim()) rows = rankSkills(rows, opts.query, opts.projectId ? projectTopic(s, opts.projectId) : "");
  return rows.map((r) => {
    const o = on.get(r.id);
    const h = helped.get(r.id);
    const w = r.locked ? wanted.get(r.id) : undefined; // only while it still needs your OK
    return { ...r, wanted_by: (w?.actor ?? null) as string | null, wanted_why: String(json<any>(w?.details, {}).why ?? ""), on: !!o, on_by: (o?.added_by ?? null) as string | null, on_why: (o?.why ?? "") as string, helped: Number(h?.yes ?? 0), not_helped: Number(h?.no ?? 0) };
  });
}

export function deleteSkill(s: Studio, id: string, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user removes skills");
  const r = s.db.get<any>("SELECT folder FROM skills WHERE id = ?", id);
  if (!r) throw notFound("Skill");
  const projects = s.db.all<{ project_id: string }>("SELECT project_id FROM project_skills WHERE skill_id = ?", id).map((x) => x.project_id);
  s.db.run("DELETE FROM skills WHERE id = ?", id);
  if (r.folder.startsWith(libraryDir(s))) fs.rmSync(r.folder, { recursive: true, force: true });
  for (const p of projects) deploy(s, p);
  s.emit({ topic: "integrations", project_id: null });
}

/** Skills that fit this project: its rule set and description against each skill's text. */
export function suggestSkills(s: Studio, projectId: string, limit = 25) {
  const p = getProject(s, projectId);
  const set = s.db.get<any>("SELECT r.name, r.description FROM projects p LEFT JOIN rule_sets r ON r.id = COALESCE(p.rule_set_id, 'rs_base') WHERE p.id = ?", projectId);
  const text = `${p.name} ${p.description ?? ""} ${p.requirements ?? ""} ${set?.name ?? ""} ${set?.description ?? ""}`;
  const w = words(text);
  return s.db
    .all<any>("SELECT * FROM skills")
    .map(rowToSkill)
    .map((r) => ({ r, sc: overlap(w, words(`${r.name.replace(/[-_]/g, " ")} ${r.description} ${r.source.replace(/[-_/]/g, " ")}`)) }))
    .filter((x) => x.sc > 0.02)
    .sort((a, b) => b.sc - a.sc)
    .slice(0, limit)
    .map((x) => x.r);
}

/** Turns skills on or off for a project and updates its folder straight away. */
export function setProjectSkills(s: Studio, projectId: string, ids: string[], on: boolean, actor = "user") {
  // (Agents turn skills on one at a time with a reason: agentSkillOn.)
  if (actor !== "user") throw forbidden("Only the user chooses a project's skills");
  getProject(s, projectId);
  for (const id of ids) {
    const r = s.db.get<any>("SELECT * FROM skills WHERE id = ?", id);
    if (!r) throw notFound(`Skill ${id}`);
    if (on && rowToSkill(r).locked) throw conflict(`"${r.name}" has safety warnings: open it, read them and allow it first`);
    if (on) s.db.run("INSERT OR IGNORE INTO project_skills (project_id, skill_id, added_by, added_at) VALUES (?,?,'user',?)", projectId, id, now());
    else s.db.run("DELETE FROM project_skills WHERE project_id = ? AND skill_id = ?", projectId, id);
  }
  const placed = deploy(s, projectId);
  s.emit({ topic: "integrations", project_id: projectId });
  return { on: projectSkills(s, projectId).length, placed };
}

/** You looked at a skill's warnings: allow it (or lock it again, which takes it out of every project's folder). */
export function reviewSkill(s: Studio, id: string, ok: boolean, actor = "user") {
  if (actor !== "user") throw forbidden("Only the user allows a skill with warnings");
  if (!s.db.get("SELECT 1 FROM skills WHERE id = ?", id)) throw notFound("Skill");
  s.db.run("UPDATE skills SET reviewed_at = ? WHERE id = ?", ok ? now() : null, id);
  s.log({ actor: "user", sessionId: null }, null, ok ? "skills.allow" : "skills.lock", { type: "skill", id });
  for (const p of s.db.all<{ project_id: string }>("SELECT project_id FROM project_skills WHERE skill_id = ?", id)) deploy(s, p.project_id);
  s.emit({ topic: "integrations", project_id: null });
  return rowToSkill(s.db.get<any>("SELECT * FROM skills WHERE id = ?", id));
}

/** The project's skills that can be used (one with unread warnings isn't, even if it's on). */
export function projectSkills(s: Studio, projectId: string): Skill[] {
  return s.db
    .all<any>("SELECT k.* FROM project_skills ps JOIN skills k ON k.id = ps.skill_id WHERE ps.project_id = ? ORDER BY k.name", projectId)
    .map(rowToSkill)
    .filter((k) => !k.locked);
}

/** One skill by name. Several can share a name: then the source has to say which. */
export function findSkill(s: Studio, name: string, source?: string): Skill {
  const rows = s.db.all<any>(`SELECT * FROM skills WHERE name = ? COLLATE NOCASE${source ? " AND source = ? COLLATE NOCASE" : ""} ORDER BY source`, name.trim(), ...(source ? [source.trim()] : []));
  if (!rows.length) throw notFound(`Skill "${name}"${source ? ` from ${source}` : ""}`);
  if (rows.length > 1) throw conflict(`${rows.length} skills are called "${name}". Say which with source: ${rows.map((r) => `${r.source} (${String(r.description).slice(0, 100)})`).join("; ")}`);
  const r = rows[0];
  // Not looked at by the current check yet: checked now, before anyone uses it.
  if (r.scan_version < SCAN_VERSION) saveScan(s, r.id, scanSkill(r.folder, allowedSites(s)), r.hash);
  return rowToSkill(s.db.get<any>("SELECT * FROM skills WHERE id = ?", r.id));
}

/** An agent turns a skill on for its project (it has no warnings, or you allowed them). */
export function agentSkillOn(s: Studio, projectId: string, skillId: string, agent: string, why: string) {
  const k = s.db.get<any>("SELECT * FROM skills WHERE id = ?", skillId);
  if (!k) throw notFound("Skill");
  if (rowToSkill(k).locked) throw forbidden("This skill has warnings the user hasn't allowed");
  if (!s.db.get("SELECT 1 FROM project_skills WHERE project_id = ? AND skill_id = ?", projectId, skillId)) {
    const mine = s.db.all<{ name: string }>("SELECT k.name FROM project_skills ps JOIN skills k ON k.id = ps.skill_id WHERE ps.project_id = ? AND ps.added_by <> 'user'", projectId);
    if (mine.length >= AGENT_SKILL_LIMIT) throw conflict(`${mine.length} skills were already turned on by you two (the limit). Turn off one you no longer need first (skill_use with on: false): ${mine.map((x) => x.name).join(", ")}.`);
    s.db.run("INSERT INTO project_skills (project_id, skill_id, added_by, why, added_at) VALUES (?,?,?,?,?)", projectId, skillId, agent, why.slice(0, 500), now());
    s.log({ actor: agent as any, sessionId: null }, projectId, "skills.agent_on", { type: "skill", id: skillId }, { name: k.name, why });
  }
  deploy(s, projectId);
  s.emit({ topic: "integrations", project_id: projectId });
}

/** An agent turns off a skill the agents turned on (yours stay). */
export function agentSkillOff(s: Studio, projectId: string, skillId: string, agent: string) {
  const r = s.db.get<{ added_by: string }>("SELECT added_by FROM project_skills WHERE project_id = ? AND skill_id = ?", projectId, skillId);
  if (!r) return;
  if (r.added_by === "user") throw forbidden("The user turned this skill on, so only the user turns it off");
  s.db.run("DELETE FROM project_skills WHERE project_id = ? AND skill_id = ?", projectId, skillId);
  s.log({ actor: agent as any, sessionId: null }, projectId, "skills.agent_off", { type: "skill", id: skillId });
  deploy(s, projectId);
  s.emit({ topic: "integrations", project_id: projectId });
}

/** Did a skill help? Said when a task is finished; shown in search so good ones are picked again. */
export function skillFeedback(s: Studio, projectId: string, agent: string, taskId: string | null, list: { name: string; source?: string; helped: boolean; note?: string }[]) {
  for (const x of list) {
    let k: Skill;
    try {
      k = findSkill(s, x.name, x.source);
    } catch {
      // Same name in several repos: the one that's on for this project is meant.
      const on = projectSkills(s, projectId).filter((y) => y.name.toLowerCase() === x.name.trim().toLowerCase());
      if (on.length !== 1) continue; // never worth failing a finished task over
      k = on[0];
    }
    s.db.run("INSERT INTO skill_feedback (id, project_id, skill_id, task_id, agent, helped, note, created_at) VALUES (?,?,?,?,?,?,?,?)", newId("skf"), projectId, k.id, taskId, agent, x.helped ? 1 : 0, (x.note ?? "").slice(0, 1000), now());
  }
  if (list.length) s.emit({ topic: "integrations", project_id: projectId });
}

/** Where each CLI looks for a project's skills. */
const TARGETS: { dir: string; agents: Skill["agents"][] }[] = [
  { dir: ".claude/skills", agents: ["claude", "both"] },
  { dir: ".agents/skills", agents: ["codex", "both"] },
  { dir: ".codex/skills", agents: ["codex", "both"] },
];
const MANIFEST = ".brimtail-skills.json";

/**
 * Places the project's skills in its folder (and removes ones Brimtail placed that are now off).
 * Folders Brimtail didn't place are never touched.
 */
export function deploy(s: Studio, projectId: string): number {
  const root = getProject(s, projectId).root_path;
  if (!root || !fs.existsSync(root)) return 0;
  const skills = projectSkills(s, projectId);
  let placed = 0;
  for (const t of TARGETS) {
    const dir = path.join(root, t.dir);
    const want = skills.filter((k) => t.agents.includes(k.agents));
    const manifestFile = path.join(dir, MANIFEST);
    const before: string[] = fs.existsSync(manifestFile) ? json<string[]>(fs.readFileSync(manifestFile, "utf8"), []) : [];
    if (!want.length && !before.length) continue;
    fs.mkdirSync(dir, { recursive: true });
    const names: string[] = [];
    const used = new Set<string>();
    for (const k of want) {
      let n = safe(k.name);
      if (used.has(n)) n = `${n}-${k.id.slice(-4)}`;
      used.add(n);
      const dest = path.join(dir, n);
      // Ours to replace only if we placed it before, or nothing is there.
      if (fs.existsSync(dest) && !before.includes(n)) continue;
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(k.folder, dest, { recursive: true });
      names.push(n);
      placed++;
    }
    for (const old of before) if (!names.includes(old)) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
    fs.writeFileSync(manifestFile, JSON.stringify(names), "utf8");
  }
  return placed;
}

// ---------------- for the agents ----------------

/** The short list the agents plan from: this project's skills, one line each. */
export function skillIndex(s: Studio, projectId: string) {
  const on = projectSkills(s, projectId);
  return {
    on_for_this_project: on.map((k) => `${k.name} [${k.agents}] (${k.source}): ${k.description.slice(0, 140)}`),
    in_library: s.db.get<{ n: number }>("SELECT COUNT(*) n FROM skills")?.n ?? 0,
    note: "Need another? skill_search the library, then turn on what fits with skill_use.",
  };
}

export function skillGet(s: Studio, name: string, source?: string) {
  const k = findSkill(s, name, source);
  if (k.locked) throw forbidden(`"${k.name}" is locked: it has safety warnings (${[...new Set(k.risks.filter((r) => r.danger).map((r) => r.what))].join("; ")}). Ask for it with skill_use; the user decides.`);
  const md = fs.readdirSync(k.folder).find((f) => f.toLowerCase() === "skill.md");
  const text = md ? fs.readFileSync(path.join(k.folder, md), "utf8") : "";
  return {
    name: k.name,
    agents: k.agents,
    source: k.source,
    instructions: text.length > 20_000 ? text.slice(0, 20_000) + "\n[…shortened]" : text,
    other_files: skillFiles(k.folder).list.map((f) => path.relative(k.folder, f)).filter((f) => f.toLowerCase() !== "skill.md").slice(0, 50),
    notes: [...new Set(k.risks.map((r) => r.what))],
  };
}
