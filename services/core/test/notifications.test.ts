import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StudioEvent } from "@brimtail/shared-types";
import { makeStudio, seedTwoProjects, call } from "./helpers.js";

let env: ReturnType<typeof makeStudio>;
beforeEach(() => (env = makeStudio()));
afterEach(() => env.cleanup());

const capture = () => {
  const seen: any[] = [];
  env.s.events.on("event", (e: StudioEvent) => e.topic === "notifications" && e.data && seen.push(e.data));
  return seen;
};

describe("notification spam protection", () => {
  it("repeats within 10 minutes refresh the existing notification instead of a new pop-up", () => {
    const seen = capture();
    env.s.notify(null, "usage_warning", "codex low", "a");
    env.s.notify(null, "usage_warning", "codex low", "b");
    env.s.notify(null, "usage_warning", "codex low", "c");
    expect(env.s.listNotifications()).toHaveLength(1);
    expect(env.s.listNotifications()[0].body).toBe("c");
    expect(seen.map((x) => x.desktop)).toEqual([true, false, false]);
    env.s.markNotificationsRead("all");
    env.s.notify(null, "usage_warning", "codex low", "d"); // once read, a new one is allowed
    expect(env.s.listNotifications()).toHaveLength(2);
  });

  it("the user's own actions never pop up on the desktop", () => {
    const seen = capture();
    env.s.inUserAction = true;
    env.s.notify(null, "usage_limit", "codex reached its usage limit");
    env.s.inUserAction = false;
    expect(seen[0].desktop).toBe(false);
    expect(env.s.listNotifications()).toHaveLength(1); // still in the bell list
  });

  it("agent-caused notifications still pop up", () => {
    const seed = seedTwoProjects(env.s);
    const seen = capture();
    call(env.s, seed.aCodex, "agent_report_blocker", { description: "Build fails on missing dependency" });
    expect(seen.find((x) => x.category === "agent_error")?.desktop).toBe(true);
  });
});
