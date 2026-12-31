import { expect, it } from "vitest";
import { call, makeStudio, seedTwoProjects } from "./helpers.js";

it("chat uses the reported status while a task waits", () => {
  const { s, cleanup } = makeStudio();
  try {
    const x = seedTwoProjects(s);
    for (const [status, expected] of [["waiting_for_approval", "waiting"], ["blocked", "blocked"], ["testing", "testing"]]) {
      call(s, x.aClaude, "agent_report_activity", { status, activity: "Build task waits for Codex" });
      const msg = s.db.get<{ body: string }>("SELECT body FROM messages WHERE project_id=? ORDER BY rowid DESC LIMIT 1", x.A.id);
      expect(msg?.body).toContain("Claude is " + expected);
      expect(msg?.body).not.toContain("is working");
    }
  } finally { cleanup(); }
});
