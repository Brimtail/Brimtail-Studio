// Fix 6: your answer to a question doesn't start an agent that has nothing to do with it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ManagedCoordinator, updateManagedSettings, type Runner } from "../src/managed.js";
import { createProject } from "../src/domains/projects.js";
import { createTask } from "../src/domains/tasks.js";
import { answerDecision, createDecision } from "../src/domains/team.js";
import { makeStudio } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
let coordinator: ManagedCoordinator;
beforeEach(() => (env = makeStudio()));
afterEach(() => {
  coordinator.dispose();
  env.cleanup();
});

function setup() {
  const p = createProject(env.s, { name: "Idle P", root_path: fs.mkdtempSync(path.join(env.dir, "proj-")) });
  updateManagedSettings(env.s, p.id, { enabled: true, agents: { claude: true, codex: true } });
  const started: string[] = [];
  const runner: Runner = (spec) => {
    started.push(spec.agent);
    return new Promise(() => {});
  };
  coordinator = new ManagedCoordinator(env.s, runner, { debounceMs: 0, isInstalled: () => true, readCodexUsage: async () => null }).start();
  return { p, started };
}
const settle = () => new Promise((r) => setTimeout(r, 200));
const codex = { actor: "codex" as const, sessionId: null };

describe("answers start only who has something to do", () => {
  it("turning on library sharing starts nobody", async () => {
    const { p, started } = setup();
    const d = createDecision(env.s, p.id, { kind: "other",title: "Library", question: "Turn on sharing?", ref_type: "library" }, codex);
    answerDecision(env.s, p.id, d.id, { answer: "Turn it on" });
    await settle();
    expect(started).toEqual([]);
  });

  it("a look approval starts the one who asked, not the one whose task still waits for it", async () => {
    const { p, started } = setup();
    const look = createTask(env.s, p.id, { title: "Concept", assigned_agent: "codex", acceptance_criteria: ["ok"] });
    createTask(env.s, p.id, { title: "Build", assigned_agent: "claude", acceptance_criteria: ["ok"], depends_on: [look.id] });
    const d = createDecision(env.s, p.id, { kind: "concept_approval", title: "Approve the look: button", question: "OK?", ref_type: "task", ref_id: look.id }, codex);
    answerDecision(env.s, p.id, d.id, { answer: "Looks good" });
    await settle();
    expect(started).toEqual(["codex"]);
  });
});
