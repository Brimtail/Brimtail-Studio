import { expect, it } from "vitest";
import { ADMIN } from "../src/adminApi.js";
import { authorizeSession } from "../src/domains/projects.js";
import { saveCheckpoint } from "../src/domains/handoffs.js";
import { createTask } from "../src/domains/tasks.js";
import { SYSTEM } from "../src/studio.js";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

it("attributes completed work and automatic checkpoints to the right monitor card", async () => {
  const { s, cleanup } = makeStudio();
  try {
    const x = seedTwoProjects(s);
    const unused = authorizeSession(s, { project_id: x.A.id, agent_id: "claude" }).session;
    s.db.run("UPDATE sessions SET managed=1 WHERE id=?", x.aClaudeId);
    const task = createTask(s, x.A.id, { title: "Finished", assigned_agent: "claude" });
    call(s, x.aClaude, "task_claim", { task_id: task.id });
    s.db.run("UPDATE tasks SET status='completed', owner_session_id=NULL, completed_at=updated_at WHERE id=?", task.id);
    const cp = saveCheckpoint(s, x.A.id, { summary: "Automatic", state: { run_ended: true, claude: { tasks: [] } } }, SYSTEM);
    saveCheckpoint(s, x.A.id, { summary: "Other", state: { paused_by_user: true, codex: {} } }, SYSTEM);
    const rows = ADMIN["agents.monitor"](s, { project_id: x.A.id }) as any[];
    const card = (id: string) => rows.find(r => r.session.id === id);
    expect(card(unused.id)).toMatchObject({ last_completed: null, last_checkpoint: null });
    expect(card(x.aClaudeId)).toMatchObject({ last_completed: { id: task.id }, last_checkpoint: { id: cp.id } });
  } finally {
    await new Promise<void>(resolve => setImmediate(resolve));
    cleanup();
  }
});
