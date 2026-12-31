import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Db } from "../src/db.js";
import { Studio } from "../src/studio.js";
import { authorizeSession, createProject } from "../src/domains/projects.js";
import { callTool } from "../src/agentApi.js";

// Abilities are learned from the agents' settings folders (~/.claude, ~/.codex). Tests use an empty
// scratch folder instead of whatever is installed on this PC, so results don't depend on the machine.
process.env.BRIMTAIL_AGENT_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-agent-home-"));

export function makeStudio() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-test-"));
  const db = new Db(path.join(dir, "studio.sqlite"));
  const s = new Studio(db, dir);
  return { s, dir, cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

/** Two projects (A, B), each with a codex and claude session. */
export function seedTwoProjects(s: Studio) {
  const A = createProject(s, { name: "Project A" });
  const B = createProject(s, { name: "Project B" });
  const a1 = authorizeSession(s, { project_id: A.id, agent_id: "codex", label: "A codex" });
  const a2 = authorizeSession(s, { project_id: A.id, agent_id: "claude", label: "A claude" });
  const b1 = authorizeSession(s, { project_id: B.id, agent_id: "claude", label: "B claude" });
  return { A, B, aCodex: a1.token, aClaude: a2.token, bClaude: b1.token, aCodexId: a1.session.id, aClaudeId: a2.session.id, bClaudeId: b1.session.id };
}

/** Exactly one tool call. */
export const callRaw = (s: Studio, token: string | null, name: string, args: unknown = {}) => callTool(s, token, name, args) as any;

/** A tool call by an agent that, when told to rate its work first, does so and tries again. */
export function call(s: Studio, token: string | null, name: string, args: unknown = {}) {
  try {
    return callRaw(s, token, name, args);
  } catch (e: any) {
    if (!/^Rate your work first/.test(e?.message ?? "")) throw e;
    callRaw(s, token, "task_self_assess", { task_id: (args as any).task_id, rating: 8 });
    return callRaw(s, token, name, args);
  }
}

export function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e: any) {
    if (e?.code !== code) throw new Error(`Expected error code ${code}, got ${e?.code}: ${e?.message}`);
    return e;
  }
  throw new Error(`Expected error code ${code}, but the call succeeded`);
}
