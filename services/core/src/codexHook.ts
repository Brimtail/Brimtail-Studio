// Codex's half of the folder lock. Its own sandbox stops writes outside the project, but on Windows it
// can't stop reads, so Codex also runs every action past Brimtail's guard (a PreToolUse hook, like Claude).
// Codex skips hooks nobody trusted, silently. Brimtail trusts only its own hook, by its exact fingerprint
// and for this one run; never with --dangerously-bypass-hook-trust, which would also run any hook a
// project brings along (hooks run outside the sandbox).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const toml = (v: string) => JSON.stringify(v); // TOML basic strings use the same escaping

/** The hook itself. onFailure "block": if the guard can't run or answer, the action doesn't happen. */
export const codexHookConfig = (command: string) => [
  "-c", "features.hooks=true",
  "-c", `hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command=${toml(command)},timeout=30,onFailure="block"}]}]`,
];

export interface HookInfo {
  key: string;
  source: string;
  command?: string;
  currentHash: string;
  trustStatus: string;
  enabled: boolean;
}
export type ListHooks = (args: string[]) => Promise<HookInfo[]>;

/** Asks Codex's local app server which hooks a run with these settings would have. No usage spent. */
export function listCodexHooks(cli: { cmd: string; pre: string[] }, cwd: string, timeoutMs = 20_000): ListHooks {
  return (args) =>
    new Promise((resolve, reject) => {
      const p = spawn(cli.cmd, [...cli.pre, "app-server", ...args], { cwd, windowsHide: true });
      let err = "";
      const finish = (v: HookInfo[] | null, why = "") => {
        clearTimeout(timer);
        p.kill();
        v ? resolve(v) : reject(new Error(why.trim().slice(-300) || "Codex didn't list its hooks"));
      };
      const timer = setTimeout(() => finish(null, "Codex didn't answer in time"), timeoutMs);
      const send = (o: unknown) => p.stdin.write(JSON.stringify(o) + "\n");
      p.stdin.on("error", () => {});
      p.stderr.on("data", (d) => (err += d));
      p.on("error", (e) => finish(null, e.message));
      p.on("close", () => finish(null, err));
      createInterface({ input: p.stdout }).on("line", (line) => {
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
        } else if (m.id === 2) finish(m.result ? (m.result.data ?? []).flatMap((d: any) => d.hooks ?? []) : null, m.error?.message);
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "brimtail-studio", title: "Brimtail Studio", version: "0.1.0" }, capabilities: { experimentalApi: true } } });
    });
}

let lastTrust: { command: string; args: string[] } | null = null;

/**
 * The settings that switch the guard on for one Codex run, checked with Codex itself each time (an
 * update may change the fingerprint). Throws when Codex wouldn't run the guard.
 */
export async function codexHookArgs(list: ListHooks, command: string): Promise<string[]> {
  const base = codexHookConfig(command);
  const find = async (extra: string[]) => (await list([...base, ...extra])).find((h) => h.source === "sessionFlags" && h.command === command && h.enabled);
  let trust = lastTrust?.command === command ? lastTrust.args : [];
  for (let i = 0; i < 2; i++) {
    const h = await find(trust);
    if (!h) throw new Error("this version of Codex doesn't accept the hook");
    if (h.trustStatus === "trusted") {
      lastTrust = { command, args: trust };
      return [...base, ...trust];
    }
    trust = ["-c", `hooks.state={${toml(h.key)}={trusted_hash=${toml(h.currentHash)}}}`];
  }
  const h = await find(trust);
  if (h?.trustStatus !== "trusted") throw new Error("Codex didn't accept the hook as trusted");
  lastTrust = { command, args: trust };
  return [...base, ...trust];
}
