// The Codex model picker on a PC where Codex never ran: its list comes from Codex itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { codexModelOptionsNow } from "../src/modelOptions.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bt-models-"));
afterEach(() => fs.rmSync(path.join(home, ".codex"), { recursive: true, force: true }));
const list = (slug: string) => JSON.stringify({ models: [{ slug, display_name: slug, visibility: "list", supported_reasoning_levels: [{ effort: "low" }] }, { slug: "secret", visibility: "hide" }] });

it("asks Codex when it has no list yet, and leaves hidden models out", async () => {
  const o = await codexModelOptionsNow(home, async () => list("new"));
  expect(o.models).toEqual([{ id: "new", label: "new", efforts: ["low"], note: undefined }]);
});

it("uses the saved list when there is one", async () => {
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "models_cache.json"), list("saved"));
  const o = await codexModelOptionsNow(home, async () => { throw new Error("not needed"); });
  expect(o.models.map((m) => m.id)).toEqual(["saved"]);
});

it("shows only the default when Codex can't answer", async () => {
  expect((await codexModelOptionsNow(home, async () => "")).models).toEqual([]);
});
