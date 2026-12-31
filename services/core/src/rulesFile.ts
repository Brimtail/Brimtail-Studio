// The per-project rules file: a marked Brimtail Studio section in the project folder's CLAUDE.md
// (read by Claude Code) and AGENTS.md (read by Codex), so ANY chat opened in that folder follows
// the check-in and teamwork rules from its first message, not only managed runs.
// Only the marked block is ever written or removed; everything else in those files is the user's.
import fs from "node:fs";
import path from "node:path";
import { invalid } from "./errors.js";
import type { Studio } from "./studio.js";
import { getProject } from "./domains/projects.js";
import { onRulesChanged, renderRules } from "./domains/ruleSets.js";

export const RULES_BEGIN = "<!-- >>> brimtail-studio rules (written by Brimtail Studio; edit outside this block) -->";
export const RULES_END = "<!-- <<< brimtail-studio rules -->";
const FILES = ["CLAUDE.md", "AGENTS.md"];

export function rulesBlock(s: Studio, projectId: string): string {
  const p = getProject(s, projectId);
  return [
    RULES_BEGIN,
    `## Working in "${p.name}" through Brimtail Studio`,
    "",
    "You reach Brimtail Studio through the `brimtail-studio` MCP server. Your session key is bound to this one project and a fixed set of permissions; you can't change either.",
    "The user edits these rules in Brimtail (Rules page); they update here by themselves.",
    "",
    renderRules(s, projectId),
    RULES_END,
  ].join("\n");
}

function stripBlock(text: string): string {
  const a = text.indexOf(RULES_BEGIN);
  const b = text.indexOf(RULES_END);
  if (a === -1 || b < a) return text;
  return (text.slice(0, a).trimEnd() + "\n\n" + text.slice(b + RULES_END.length).trimStart()).trim();
}

function rootOf(s: Studio, projectId: string) {
  const root = getProject(s, projectId).root_path;
  if (!root) throw invalid("Link a folder to this project first (Projects → Folder)");
  if (!fs.existsSync(root)) throw invalid(`The project folder doesn't exist: ${root}`);
  return root;
}

/** Writes (or refreshes) the Brimtail block in CLAUDE.md and AGENTS.md. Returns the files written. */
export function writeRulesFiles(s: Studio, projectId: string): string[] {
  const root = rootOf(s, projectId);
  const block = rulesBlock(s, projectId);
  const written: string[] = [];
  for (const name of FILES) {
    const file = path.join(root, name);
    const rest = fs.existsSync(file) ? stripBlock(fs.readFileSync(file, "utf8")) : "";
    fs.writeFileSync(file, (rest ? rest + "\n\n" : "") + block + "\n", "utf8");
    written.push(file);
  }
  s.log({ actor: "user", sessionId: null }, projectId, "project.rules_written", null, { files: written });
  return written;
}

/** Removes only the Brimtail block; a file that held nothing else is deleted. */
export function removeRulesFiles(s: Studio, projectId: string): string[] {
  const root = rootOf(s, projectId);
  const changed: string[] = [];
  for (const name of FILES) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(RULES_BEGIN)) continue;
    const rest = stripBlock(text);
    if (rest) fs.writeFileSync(file, rest + "\n", "utf8");
    else fs.rmSync(file);
    changed.push(file);
  }
  return changed;
}

export function rulesStatus(s: Studio, projectId: string): { files: { name: string; has_block: boolean }[] } {
  const root = getProject(s, projectId).root_path;
  return {
    files: FILES.map((name) => {
      const file = root ? path.join(root, name) : "";
      return { name, has_block: !!file && fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(RULES_BEGIN) };
    }),
  };
}

/**
 * Before an agent starts a new conversation: brings the Brimtail block up to date if its text is old (a
 * Brimtail update changed the built-in rules). Folders without the block are left alone.
 */
export function refreshRulesFiles(s: Studio, projectId: string): boolean {
  if (!rulesStatus(s, projectId).files.some((f) => f.has_block)) return false;
  const root = rootOf(s, projectId);
  const block = rulesBlock(s, projectId);
  const current = FILES.every((name) => {
    const file = path.join(root, name);
    return fs.existsSync(file) && fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n").includes(block);
  });
  if (!current) writeRulesFiles(s, projectId);
  return !current;
}

// When a rule set changes, projects whose files already have the Brimtail block get the new rules.
onRulesChanged((s, projectId) => {
  if (rulesStatus(s, projectId).files.some((f) => f.has_block)) writeRulesFiles(s, projectId);
});
