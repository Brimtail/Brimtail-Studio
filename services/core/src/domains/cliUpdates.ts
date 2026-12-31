// Tells you when Claude Code or Codex is out of date. "Opus (latest)" means the latest model your
// installed Claude Code knows, so an old one quietly runs an older model. The newest version number is
// read from npm's public list (nothing about you or your projects is sent); updating is your click.
import { AGENT_IDS, type AgentId } from "@brimtail/shared-types";
import type { Studio } from "../studio.js";
import { ADAPTERS, CLI_PACKAGES } from "./integrations.js";

const EVERY_MS = 12 * 3_600_000;
const NAME: Record<AgentId, string> = { claude: "Claude Code", codex: "Codex" };

export interface CliUpdate {
  agent: AgentId;
  installed: string | null;
  latest: string | null;
  outdated: boolean;
  checked_at: string | null;
}

/** "2.1.334 (Claude Code)" and "codex-cli 0.173.0" → the number alone. */
export const versionOf = (text: string | null | undefined) => /\d+\.\d+\.\d+/.exec(text ?? "")?.[0] ?? null;

export function isOlder(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

async function fromNpm(pkg: string): Promise<string | null> {
  try {
    const r = await fetch(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/latest`, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    return r.ok ? versionOf(((await r.json()) as { version?: string }).version) : null;
  } catch {
    return null; // offline: no warning, tried again later
  }
}

export interface UpdateSources {
  installed(agent: AgentId): Promise<string | null>;
  latest(agent: AgentId): Promise<string | null>;
}
const REAL: UpdateSources = {
  installed: async (a) => {
    const d = await ADAPTERS[a].detect();
    return d.installed ? versionOf(d.version) : null;
  },
  latest: (a) => fromNpm(CLI_PACKAGES[a]),
};

const state = new Map<AgentId, CliUpdate>();
let checking: Promise<CliUpdate[]> | null = null;

export const cliUpdates = (): CliUpdate[] => AGENT_IDS.map((a) => state.get(a) ?? { agent: a, installed: null, latest: null, outdated: false, checked_at: null });

/** Looks up both tools (one check at a time). One bell notice per new version. */
export function checkCliUpdates(s: Studio, src: UpdateSources = REAL): Promise<CliUpdate[]> {
  checking ??= (async () => {
    await Promise.all(
      AGENT_IDS.map(async (a) => {
        const [installed, found] = await Promise.all([src.installed(a), src.latest(a)]);
        const latest = found ?? state.get(a)?.latest ?? null;
        const u: CliUpdate = { agent: a, installed, latest, outdated: isOlder(installed, latest), checked_at: new Date().toISOString() };
        state.set(a, u);
        if (!u.outdated) return;
        const title = `${NAME[a]} ${latest} is out`;
        if (!s.db.get("SELECT 1 FROM notifications WHERE title = ?", title))
          s.notify(null, "milestone", title, `You have ${installed}. Update it with one click in Agent Monitor, so you get the newest models.`, "info");
      }),
    );
    s.emit({ topic: "integrations", project_id: null });
    return cliUpdates();
  })().finally(() => (checking = null));
  return checking;
}

/** Checked shortly after start, then twice a day. */
export function startUpdateChecks(s: Studio): () => void {
  const go = () => void checkCliUpdates(s).catch((e) => console.error("[core] update check:", e));
  const first = setTimeout(go, 20_000);
  const timer = setInterval(go, EVERY_MS);
  first.unref();
  timer.unref();
  return () => (clearTimeout(first), clearInterval(timer));
}
