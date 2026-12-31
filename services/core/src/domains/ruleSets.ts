// Rule sets: everything the agents are told about how to work, in one editable place. Base is
// shared by every set; other sets (Roblox game, Web development...) build on it and add their own
// sections. Each project uses one set; its rules go into the project's CLAUDE.md / AGENTS.md, every
// automatic run and project_get_context. Some rules are also enforced by Brimtail's code (no self-
// approval, project isolation, bridge blocks): editing their text doesn't switch those off.
import crypto from "node:crypto";
import { json, newId, now } from "../db.js";
import { conflict, forbidden, invalid, notFound } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { BASE_ID, DEFAULT_RULE_SETS, RULE_UPGRADES, type RuleSectionDefault } from "../ruleDefaults.js";
import { POLICY_TEXT, collaborationProtocol, getCollabSettings } from "./team.js";
import { getProject } from "./projects.js";

export interface RuleSection {
  key: string;
  title: string;
  body: string;
}
export interface RuleSet {
  id: string;
  name: string;
  description: string;
  parent_id: string | null;
  sections: RuleSection[];
  builtin: boolean;
  updated_at: string;
}

/** The teamwork text with the Team settings left as placeholders (so it can be edited like the rest). */
function teamworkTemplate(): string {
  const lines = collaborationProtocol({ approval_policy: "risky_only", max_planning_rounds: 9991, max_review_rounds: 9992, capability_checkin: true, chat_activity: "all" });
  lines[0] = lines[0].replace(/^Teamwork: /, "");
  return lines.join("\n").replace("9991", "{{max_planning_rounds}}").replace("9992", "{{max_review_rounds}}").replace(POLICY_TEXT.risky_only, "{{approval_policy}}");
}

const seeded = new WeakSet<Studio>();
function defaultSections(id: string): RuleSection[] {
  const d = DEFAULT_RULE_SETS.find((x) => x.id === id);
  return (d?.sections ?? []).map((x: RuleSectionDefault) => ({ ...x, body: x.body === "{{teamwork}}" ? teamworkTemplate() : x.body }));
}

/** Adds the built-in sets the first time (your edits to them are kept afterwards). */
export function ensureRuleSets(s: Studio) {
  if (seeded.has(s)) return;
  const t = now();
  for (const d of DEFAULT_RULE_SETS)
    s.db.run(
      "INSERT OR IGNORE INTO rule_sets (id, name, description, parent_id, sections, builtin, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)",
      d.id,
      d.name,
      d.description,
      d.parent_id,
      JSON.stringify(defaultSections(d.id)),
      t,
      t,
    );
  // New built-in sections reach sets made before them (once: deleting one afterwards sticks).
  for (const u of RULE_UPGRADES) {
    if (s.db.get("SELECT 1 FROM rule_set_upgrades WHERE id = ?", u.id)) continue;
    const r = s.db.get<any>("SELECT sections FROM rule_sets WHERE id = ?", u.set);
    const add = defaultSections(u.set).find((x) => x.key === u.key);
    if (r && add) {
      const secs: RuleSection[] = json(r.sections, []);
      const have = secs.find((x) => x.key === u.key);
      if (have && u.replaces) {
        // Brimtail's own old text, never edited by you: replaced. Your version is left alone.
        if (u.replaces.includes(crypto.createHash("sha1").update(have.body).digest("hex"))) {
          have.body = add.body;
          s.db.run("UPDATE rule_sets SET sections = ?, updated_at = ? WHERE id = ?", JSON.stringify(secs), now(), u.set);
        }
      } else if (!have && !u.replaces) {
        const at = secs.findIndex((x) => x.key === u.after);
        secs.splice(at === -1 ? secs.length : at + 1, 0, add);
        s.db.run("UPDATE rule_sets SET sections = ?, updated_at = ? WHERE id = ?", JSON.stringify(secs), now(), u.set);
      }
    }
    s.db.run("INSERT INTO rule_set_upgrades (id, applied_at) VALUES (?,?)", u.id, now());
  }
  seeded.add(s);
}

const row = (r: any): RuleSet => ({ id: r.id, name: r.name, description: r.description, parent_id: r.parent_id, sections: json(r.sections, []), builtin: !!r.builtin, updated_at: r.updated_at });

export function getRuleSet(s: Studio, id: string): RuleSet {
  ensureRuleSets(s);
  const r = s.db.get<any>("SELECT * FROM rule_sets WHERE id = ?", id);
  if (!r) throw notFound("Rule set");
  return row(r);
}

export function listRuleSets(s: Studio) {
  ensureRuleSets(s);
  const uses = new Map(s.db.all<any>("SELECT COALESCE(rule_set_id, ?) id, COUNT(*) n FROM projects WHERE status = 'active' GROUP BY 1", BASE_ID).map((r) => [r.id, Number(r.n)]));
  return s.db
    .all<any>("SELECT * FROM rule_sets ORDER BY id <> ?, builtin DESC, name", BASE_ID)
    .map((r) => ({ ...row(r), projects: uses.get(r.id) ?? 0 }));
}

/** Base first, then each set down to this one. */
export function chain(s: Studio, id: string): RuleSet[] {
  const out: RuleSet[] = [];
  const seen = new Set<string>();
  for (let cur: string | null = id; cur; ) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const set = getRuleSet(s, cur);
    out.unshift(set);
    cur = set.parent_id;
  }
  if (out[0]?.id !== BASE_ID) out.unshift(getRuleSet(s, BASE_ID));
  return out;
}

const baseKeys = (s: Studio) => new Set(getRuleSet(s, BASE_ID).sections.map((x) => x.key));

/**
 * The sections a set ends up with: Base's (the same in every set), then each set's own. A set can
 * change a section it inherited from a set other than Base by using the same key.
 */
export function resolveSections(s: Studio, id: string): (RuleSection & { from: string })[] {
  const out: (RuleSection & { from: string })[] = [];
  for (const set of chain(s, id))
    for (const sec of set.sections) {
      const i = out.findIndex((x) => x.key === sec.key);
      const item = { ...sec, from: set.name };
      // Base sections can't be overridden (saving refuses it); other sections can, by key.
      if (i === -1) out.push(item);
      else out[i] = item;
    }
  return out;
}

export function projectRuleSetId(s: Studio, projectId: string): string {
  ensureRuleSets(s);
  const id = s.db.get<{ rule_set_id: string | null }>("SELECT rule_set_id FROM projects WHERE id = ?", projectId)?.rule_set_id;
  return id && s.db.get("SELECT 1 FROM rule_sets WHERE id = ?", id) ? id : BASE_ID;
}

/** The project's rules as Markdown, with its Team settings filled in. */
export function renderRules(s: Studio, projectId: string): string {
  const set = getRuleSet(s, projectRuleSetId(s, projectId));
  const c = getCollabSettings(s, projectId);
  const fill = (t: string) =>
    t
      .replaceAll("{{max_planning_rounds}}", String(c.max_planning_rounds))
      .replaceAll("{{max_review_rounds}}", String(c.max_review_rounds))
      .replaceAll("{{approval_policy}}", POLICY_TEXT[c.approval_policy]);
  return [`Rule set: ${set.name}`, "", ...resolveSections(s, set.id).flatMap((x) => [`**${x.title}**`, fill(x.body).trim(), ""])].join("\n").trim();
}

function cleanSections(sections: unknown): RuleSection[] {
  if (!Array.isArray(sections)) throw invalid("Sections must be a list");
  const keys = new Set<string>();
  return sections.slice(0, 60).map((x: any, i) => {
    const title = String(x?.title ?? "").trim().slice(0, 120);
    const body = String(x?.body ?? "").trim().slice(0, 12_000);
    if (!title || !body) throw invalid(`Section ${i + 1} needs a title and text`);
    const key = (String(x?.key ?? "").trim() || title.toLowerCase().replace(/[^a-z0-9]+/g, "_")).slice(0, 60);
    if (keys.has(key)) throw invalid(`Two sections are both "${key}"`);
    keys.add(key);
    return { key, title, body };
  });
}

/** Creates (no id) or updates a set. Only you change rules. */
export function saveRuleSet(s: Studio, input: { id?: string; name: string; description?: string; parent_id?: string | null; sections: unknown }, a: Actx = USER): RuleSet {
  if (a.actor !== "user") throw forbidden("Only the user changes rule sets");
  ensureRuleSets(s);
  const name = String(input.name ?? "").trim().slice(0, 80);
  if (!name) throw invalid("Give the rule set a name");
  const sections = cleanSections(input.sections);
  const isBase = input.id === BASE_ID;
  const parent = isBase ? null : input.parent_id || BASE_ID;
  if (!isBase) {
    getRuleSet(s, parent!);
    // No loops: the parent can't be this set or built on it.
    if (input.id) for (const set of chain(s, parent!)) if (set.id === input.id) throw invalid("A set can't be built on itself");
    const shared = baseKeys(s);
    const clash = sections.find((x) => shared.has(x.key));
    if (clash) throw invalid(`"${clash.title}" is a Base section, shared by every set: change it in Base instead.`);
  }
  const t = now();
  if (input.id) {
    getRuleSet(s, input.id);
    s.db.run("UPDATE rule_sets SET name = ?, description = ?, parent_id = ?, sections = ?, updated_at = ? WHERE id = ?", name, String(input.description ?? "").slice(0, 300), parent, JSON.stringify(sections), t, input.id);
  } else {
    input.id = newId("rs");
    s.db.run(
      "INSERT INTO rule_sets (id, name, description, parent_id, sections, builtin, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?)",
      input.id,
      name,
      String(input.description ?? "").slice(0, 300),
      parent,
      JSON.stringify(sections),
      t,
      t,
    );
  }
  s.log(a, null, "rules.save", { type: "rule_set", id: input.id }, { name });
  afterChange(s);
  return getRuleSet(s, input.id);
}

/** Built-in sets only: back to how Brimtail wrote them. */
export function resetRuleSet(s: Studio, id: string, a: Actx = USER): RuleSet {
  if (a.actor !== "user") throw forbidden("Only the user changes rule sets");
  const d = DEFAULT_RULE_SETS.find((x) => x.id === id);
  if (!d) throw invalid("Only built-in sets can be reset");
  s.db.run("UPDATE rule_sets SET name = ?, description = ?, parent_id = ?, sections = ?, updated_at = ? WHERE id = ?", d.name, d.description, d.parent_id, JSON.stringify(defaultSections(id)), now(), id);
  afterChange(s);
  return getRuleSet(s, id);
}

/** Projects using it move to the set it was built on; sets built on it are rebuilt on that too. */
export function deleteRuleSet(s: Studio, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user changes rule sets");
  if (id === BASE_ID) throw conflict("Base is shared by every set and can't be deleted");
  const set = getRuleSet(s, id);
  const to = set.parent_id ?? BASE_ID;
  s.db.run("UPDATE projects SET rule_set_id = ? WHERE rule_set_id = ?", to, id);
  s.db.run("UPDATE rule_sets SET parent_id = ? WHERE parent_id = ?", to, id);
  s.db.run("DELETE FROM rule_sets WHERE id = ?", id);
  s.log(a, null, "rules.delete", { type: "rule_set", id }, { name: set.name });
  afterChange(s);
}

export function setProjectRuleSet(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (a.actor !== "user") throw forbidden("Only the user chooses a project's rule set");
  getProject(s, projectId);
  getRuleSet(s, id);
  s.db.run("UPDATE projects SET rule_set_id = ? WHERE id = ?", id, projectId);
  s.log(a, projectId, "rules.project_set", { type: "project", id: projectId }, { rule_set: id });
  afterChange(s, projectId);
  return { project_id: projectId, rule_set_id: id };
}

/** Rules changed: refresh the rules files of the projects that have them (never creates new ones). */
let rewrite: ((s: Studio, projectId: string) => void) | null = null;
export function onRulesChanged(fn: (s: Studio, projectId: string) => void) {
  rewrite = fn;
}
function afterChange(s: Studio, onlyProject?: string) {
  s.emit({ topic: "team", project_id: onlyProject ?? null });
  if (!rewrite) return;
  for (const p of s.db.all<{ id: string }>(`SELECT id FROM projects WHERE root_path IS NOT NULL${onlyProject ? " AND id = ?" : ""}`, ...(onlyProject ? [onlyProject] : [])))
    try {
      rewrite(s, p.id);
    } catch {
      // a missing folder shouldn't stop the others
    }
}
