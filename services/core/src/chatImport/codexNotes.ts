// Codex as a memory writer: it gets text and gives text back, and can't do anything else. Codex has no
// single "no tools" switch, so it's locked three ways, each of which held on its own when tried with
// the real Codex: its tools are switched off, a hook refuses every action, and its sandbox is read-only
// in a fresh empty folder. When this Codex doesn't offer all of that, it isn't used.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { codexHookArgs, listCodexHooks } from "../codexHook.js";
import { invalid } from "../errors.js";
import { resolveCli } from "../managed.js";
import { killPids } from "../procs.js";
import type { Answer, Worker } from "./notes.js";

const OPTIONS = ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "--json", "--color", "--web-search", "--no-subagents", "--no-read-memories", "--disable"];
/** What runs commands: these have to be there to be switched off, else this is a Codex we don't know. */
const NEEDED = ["shell_tool", "unified_exec", "code_mode_host", "hooks"];
const OFF = ["shell_tool", "unified_exec", "code_mode_host", "apps", "browser_use", "browser_use_external", "computer_use", "image_generation", "in_app_browser", "multi_agent", "plugins", "tool_suggest", "view_image", "goals", "sleep_tool", "shell_snapshot", "skill_mcp_dependency_install", "memories"];
const REFUSE = process.platform === "win32" ? "cmd.exe /c exit 2" : "exit 2";

/** The features to switch off, or null when this Codex can't be locked. */
export function lockable(help: string, features: string): string[] | null {
  const options = new Set(help.split(/[\s,]+/));
  const known = new Set(features.split("\n").map((l) => l.trim().split(/\s+/)[0]));
  return OPTIONS.every((o) => options.has(o)) && NEEDED.every((f) => known.has(f)) ? OFF.filter((f) => known.has(f)) : null;
}

export const lockedArgs = (off: string[], hook: string[], cwd: string, model: { model: string; effort: string }) => [
  "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "--json", "--color", "never",
  "--web-search", "disabled", "--no-subagents", "--no-read-memories", ...off.flatMap((f) => ["--disable", f]),
  "-c", 'approval_policy="never"', "-c", "project_doc_max_bytes=0",
  ...(model.model ? ["-c", `model=${JSON.stringify(model.model)}`] : []), ...(model.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(model.effort)}`] : []),
  ...hook, "-C", cwd, "-",
];

const LIMIT = /usage limit|rate.limit|try again at|quota|hit your limit|out of (usage|credits)/i;

/** Reads what a run prints. Throws as soon as Codex did something other than answering. */
export function answerReader() {
  let last = "", problem = "", finished = false;
  const usage = { tokens_in: 0, tokens_out: 0 };
  return {
    line(text: string) {
      let m: any;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (m.item) {
        const { type, tool } = m.item;
        if (type === "agent_message") last = String(m.item.text ?? last);
        // Its command tool stays in its list, but there's nothing behind it: asking for it only fails.
        else if (!["reasoning", "error", "todo_list"].includes(type) && !(type === "tool_call" && tool === "exec")) throw new Error(`Codex tried to do something else than write (${type}), so its answer was thrown away`);
      } else if (m.type === "turn.completed") {
        finished = true;
        usage.tokens_in += m.usage?.input_tokens ?? 0;
        usage.tokens_out += m.usage?.output_tokens ?? 0;
      } else if (m.type === "turn.failed" || m.type === "error") problem = String(m.error?.message ?? m.message ?? "failed");
    },
    result(code: number | null, stderr: string): Omit<Answer, "model"> {
      if (code === 0 && finished && last) return { text: last, ...usage };
      const why = problem || stderr.trim().slice(-300) || "no answer";
      throw new Error(LIMIT.test(why) ? "usage limit" : `Codex didn't answer properly (${why.slice(0, 200)})`);
    },
  };
}

let cached: { js: string; mtime: number; expires: number; off: Promise<string[] | null> } | undefined;
async function checkedCli() {
  const cli = resolveCli("codex");
  if (!cli) return null;
  const mtime = fs.statSync(cli.pre[0]!).mtimeMs;
  if (!cached || cached.js !== cli.pre[0] || cached.mtime !== mtime || Date.now() > cached.expires) {
    const ask = async (...a: string[]) => (await promisify(execFile)(cli.cmd, [...cli.pre, ...a], { cwd: os.tmpdir(), windowsHide: true, timeout: 15_000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })).stdout;
    cached = { js: cli.pre[0]!, mtime, expires: Date.now() + 60_000, off: Promise.all([ask("exec", "--help"), ask("features", "list")]).then(([h, f]) => lockable(h, f), () => null) };
  }
  const off = await cached.off;
  return off ? { ...cli, off } : null;
}

export const codexWorker: Worker = {
  available: async () => !!(await checkedCli().catch(() => null)),
  async run(prompt, signal, model) {
    const cli = await checkedCli();
    signal.throwIfAborted();
    if (!cli) throw invalid("Codex isn't available on this PC in a version Brimtail can lock");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "brimtail-notes-"));
    try {
      const hook = await codexHookArgs(listCodexHooks(cli, cwd), REFUSE);
      signal.throwIfAborted();
      const a = await new Promise<Omit<Answer, "model">>((resolve, reject) => {
        const child = spawn(cli.cmd, [...cli.pre, ...lockedArgs(cli.off, hook, cwd, model)], { cwd, windowsHide: true });
        const read = answerReader();
        let rest = "", err = "", size = 0, broke: unknown;
        // codex.js starts the real program: both have to go.
        const stop = (why: unknown) => {
          broke ??= why;
          if (child.pid) killPids([child.pid]);
        };
        const abort = () => stop(new Error("Stopped"));
        signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => stop(new Error("Codex took longer than 15 minutes")), 15 * 60_000);
        const feed = (lines: string[]) => {
          try {
            for (const l of lines) read.line(l);
          } catch (e) {
            stop(e);
          }
        };
        child.stdout.setEncoding("utf8").on("data", (d: string) => {
          if ((size += d.length) > 8 * 1024 * 1024) return stop(new Error("Codex's answer was far too long"));
          const lines = (rest + d).split("\n");
          rest = lines.pop()!;
          feed(lines);
        });
        child.stderr.setEncoding("utf8").on("data", (d: string) => (err = (err + d).slice(-4000)));
        child.stdin.on("error", () => {}); // it ended early: its exit says why
        const over = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        };
        child.on("error", (e) => (over(), reject(e)));
        child.on("close", (code) => {
          over();
          feed([rest]);
          if (broke) return reject(broke);
          try {
            resolve(read.result(code, err));
          } catch (e) {
            reject(e);
          }
        });
        child.stdin.end(prompt);
      });
      return { ...a, model: model.model || undefined };
    } finally {
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  },
};
