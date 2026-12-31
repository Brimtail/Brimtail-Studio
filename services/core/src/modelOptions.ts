// The models each agent's CLI offers, for the Managed panel's model picker. Read from the CLIs'
// own files on this PC; Codex itself is asked when it has no file yet.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelOptions } from "@brimtail/shared-types";
import { run } from "./domains/integrations.js";
import { resolveCli } from "./managed.js";

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/** Claude Code accepts these aliases for "the latest model of that family". */
export function claudeModelOptions(home = os.homedir()): ModelOptions {
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const settings = readJson(path.join(home, ".claude", "settings.json"));
  return {
    agent: "claude",
    models: [
      { id: "haiku", label: "Haiku (latest)", efforts, note: "Fastest and lightest on usage; fine for small, well-defined tasks" },
      { id: "sonnet", label: "Sonnet (latest)", efforts, note: "Good balance: uses much less usage than Opus" },
      { id: "opus", label: "Opus (latest)", efforts, note: "Strongest for hard work; uses the most usage" },
      { id: "fable", label: "Fable (latest)", efforts },
    ],
    cli_default: { model: typeof settings?.model === "string" ? settings.model : null, effort: typeof settings?.effortLevel === "string" ? settings.effortLevel : null },
  };
}

/** Codex's own model list, as the picker shows it. */
export function codexModels(list: any): ModelOptions["models"] {
  const raw: any[] = Array.isArray(list?.models) ? list.models : Array.isArray(list) ? list : [];
  return raw
    .filter((m) => m && (m.slug || m.id) && m.visibility !== "hide")
    .map((m) => ({
      id: String(m.slug ?? m.id),
      label: String(m.display_name ?? m.slug ?? m.id),
      efforts: (m.supported_reasoning_levels ?? []).map((e: any) => (typeof e === "string" ? e : e?.effort)).filter((e: unknown): e is string => typeof e === "string"),
      note: typeof m.description === "string" ? m.description.slice(0, 160) : undefined,
    }));
}

/** Codex keeps the list of models your account can use in ~/.codex/models_cache.json. */
export function codexModelOptions(home = os.homedir()): ModelOptions {
  const dir = path.join(home, ".codex");
  const models = codexModels(readJson(path.join(dir, "models_cache.json")));
  let model: string | null = null;
  let effort: string | null = null;
  try {
    const toml = fs.readFileSync(path.join(dir, "config.toml"), "utf8");
    // Only top-level keys (before the first [table]).
    const top = toml.split(/^\s*\[/m)[0];
    model = /^\s*model\s*=\s*"([^"]+)"/m.exec(top)?.[1] ?? null;
    effort = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(top)?.[1] ?? null;
  } catch {
    /* no config */
  }
  return { agent: "codex", models, cli_default: { model, effort } };
}

/** That file only exists after Codex's first run. Until then Codex is asked for its list: no model call, no usage spent. */
export async function codexModelOptionsNow(home = os.homedir(), ask = askCodex): Promise<ModelOptions> {
  const o = codexModelOptions(home);
  if (o.models.length) return o;
  try {
    return { ...o, models: codexModels(JSON.parse(await ask())) };
  } catch {
    return o; // not installed, or an old version without this command
  }
}

async function askCodex(): Promise<string> {
  const cli = resolveCli("codex");
  return cli ? (await run(cli.cmd, [...cli.pre, "debug", "models"], { timeoutMs: 20_000 })).stdout : "";
}

/**
 * The model and effort an agent will actually run with when Brimtail passes nothing: what you picked,
 * else the CLI's own config, else what the CLI reported on its most recent automatic run.
 */
export function effectiveModel(
  agent: "claude" | "codex",
  chosen: { model: string; effort: string },
  lastReported: { model: string | null; effort: string | null } | null,
  home = os.homedir(),
): { model: string; effort: string; source: string } {
  const def = (agent === "claude" ? claudeModelOptions(home) : codexModelOptions(home)).cli_default;
  const pick = (mine: string, cfg: string | null, rep: string | null | undefined, kind: string) =>
    mine
      ? { v: mine, src: `picked in Brimtail` }
      : cfg
        ? { v: cfg, src: `your ${agent === "claude" ? "Claude Code" : "Codex"} config` }
        : rep
          ? { v: rep, src: `what the CLI reported on its last run` }
          : { v: `the CLI's built-in default ${kind}`, src: "not known yet" };
  const m = pick(chosen.model, def.model, lastReported?.model, "model");
  const e = pick(chosen.effort, def.effort, lastReported?.effort, "effort");
  return { model: m.v, effort: e.v, source: m.src === e.src ? m.src : `model: ${m.src}; effort: ${e.src}` };
}
