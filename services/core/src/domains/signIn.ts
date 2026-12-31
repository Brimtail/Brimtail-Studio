// Are Claude Code and Codex installed and signed in? Each tool is asked with its own command. Only yes
// or no is kept: the answer's account details are never stored, logged or shown.
import { type ChildProcess, spawn } from "node:child_process";
import { AGENT_IDS, type AgentId, type AgentSetup, type SignIn } from "@brimtail/shared-types";
import { invalid } from "../errors.js";
import { resolveCli } from "../managed.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { versionOf } from "./cliUpdates.js";
import { ADAPTERS, run } from "./integrations.js";

const NAME: Record<AgentId, string> = { claude: "Claude Code", codex: "Codex" };
const STATUS: Record<AgentId, string[]> = { claude: ["auth", "status"], codex: ["login", "status"] };
const LOGIN: Record<AgentId, string[]> = { claude: ["auth", "login"], codex: ["login"] };

/** The tool's answer as yes, no, or null when it can't be told (an old version, another wording). */
export function signedIn(agent: AgentId, r: { code: number; stdout: string; stderr: string }): boolean | null {
  if (agent === "claude") {
    try {
      const v = JSON.parse(r.stdout).loggedIn;
      return typeof v === "boolean" ? v : null;
    } catch {
      return null;
    }
  }
  const text = `${r.stdout}\n${r.stderr}`;
  if (/not logged in/i.test(text)) return false;
  return r.code === 0 && /logged in/i.test(text) ? true : null;
}

export async function agentSetup(): Promise<AgentSetup[]> {
  return Promise.all(
    AGENT_IDS.map(async (agent) => {
      const cli = resolveCli(agent);
      if (!cli) return { agent, name: NAME[agent], installed: false, version: null, signed_in: null };
      const [found, status] = await Promise.all([ADAPTERS[agent].detect(), run(cli.cmd, [...cli.pre, ...STATUS[agent]], { timeoutMs: 20_000 })]);
      return { agent, name: NAME[agent], installed: true, version: versionOf(found.version), signed_in: signedIn(agent, status) };
    }),
  );
}

/** How long you have to finish in the browser. */
const WAIT_MS = 10 * 60_000;
let current: { state: SignIn; proc: ChildProcess } | null = null;
let last: SignIn | null = null;
/** The sign-in that's going on, or how the last one ended. */
export const getSignIn = (): SignIn | null => current?.state ?? last;

/** Stops waiting for a sign-in (also when Brimtail closes). An account that's signed in already stays so. */
export function stopSignIn() {
  const p = current?.proc;
  current = null;
  last = null;
  if (p?.pid && p.exitCode === null) spawn("taskkill.exe", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => p.kill());
}

/**
 * Runs the tool's own sign-in, which opens its maker's page in your browser. What it prints is thrown
 * away unread: Brimtail only learns whether it ended well. With `window` it runs in a normal window
 * instead, for when no page opened by itself.
 */
export function openSignIn(s: Studio, agent: AgentId, window = false, a: Actx = USER, start: typeof spawn = spawn) {
  if (a.actor !== "user") throw invalid("Only the user can sign in");
  if (!AGENT_IDS.includes(agent)) throw invalid("Unknown agent");
  const cli = resolveCli(agent);
  if (!cli) throw invalid(`${NAME[agent]} isn't installed yet`);
  stopSignIn();
  const changed = () => s.emit({ topic: "integrations", project_id: null });
  s.log(a, null, "cli.sign_in", { type: "package", id: agent });
  if (window) {
    // Fixed programs and arguments only, never typed text.
    const line = [cli.cmd, ...cli.pre, ...LOGIN[agent]].map((x) => (/[\s&()^]/.test(x) ? `"${x}"` : x)).join(" ");
    start("cmd.exe", ["/d", "/s", "/c", `"start "Sign in to ${NAME[agent]}" cmd.exe /d /s /k "${line}""`], { windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: "ignore" }).on("error", () => {}).unref();
    changed();
    return { ok: true };
  }
  const proc = start(cli.cmd, [...cli.pre, ...LOGIN[agent]], { windowsHide: true, stdio: "ignore" });
  const mine = { state: { agent, status: "waiting" } as SignIn, proc };
  current = mine;
  const end = (status: SignIn["status"]) => {
    clearTimeout(timer);
    if (current !== mine) return; // stopped, or started again
    current = null;
    last = { agent, status };
    changed();
  };
  const timer = setTimeout(() => {
    if (current !== mine) return;
    stopSignIn();
    last = { agent, status: "failed" };
    changed();
  }, WAIT_MS);
  timer.unref();
  proc.on("exit", (code) => end(code === 0 ? "done" : "failed"));
  proc.on("error", () => end("failed"));
  changed();
  return { ok: true };
}
