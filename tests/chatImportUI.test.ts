import { expect, it } from "vitest";
import { filterChats, isBusy, many, progressText, sizeLabel, type LinkInfo } from "../apps/desktop/src/lib/chatImport";

it("searches names, folders, sizes and dates the way they're shown", () => {
  const chats = [{ name: "Bean [counter]", folder: "Tea", updatedAt: "2026-11-02", bytes: 2048, id: "a", source: "claude" as const }];
  for (const q of [" [COUNT", "tea", "2026", "2 KB", "Claude", "nov 2"]) expect(filterChats(chats, q, () => "Nov 2, 10:00"), q).toEqual(chats);
  expect(filterChats(chats, "*")).toEqual([]);
  expect([sizeLabel(12), sizeLabel(3 * 1048576), sizeLabel(2 * 1073741824)]).toEqual(["12 B", "3.0 MB", "2.0 GB"]);
  expect([many(1, "file"), many(0, "file"), many(2, "memory", "memories")]).toEqual(["1 file", "0 files", "2 memories"]);
});

it("says where a connected chat stands", () => {
  const at = (round: string, notes: string) => ({ source: "claude", messages: 5, memories: 3, copy: { running: false }, round: { status: round, completed: 1, total: 4 }, notes: { status: notes, completed: 2, total: 6, memories: 3 } }) as unknown as LinkInfo;
  expect(progressText(at("running", "none"))).toContain("1 of 4");
  expect(progressText(at("done", "running"))).toContain("2 of 6 parts, 3 memories");
  expect(progressText(at("done", "limit"))).toContain("Waiting for your Claude usage");
  expect(progressText({ ...at("done", "limit"), source: "codex" })).toContain("Waiting for your Codex usage");
  expect(progressText(at("done", "done"))).toBe("Up to date: 5 messages, 3 memories");
  expect([isBusy(at("running", "none")), isBusy(at("done", "running")), isBusy(at("done", "done")), isBusy(at("paused", "none"))]).toEqual([true, true, false, false]);
});
