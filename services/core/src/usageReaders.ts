// Reads each agent's real subscription usage through the tools' own supported outputs.
// Nothing here touches login files or private endpoints:
//  - Claude Code reports `rate_limit_event`s in its stream-json output (5-hour and weekly windows).
//  - Codex's local app server answers `account/rateLimits/read` without any model call.
import { spawn } from "node:child_process";
import os from "node:os";
import type { AgentId } from "@brimtail/shared-types";
import type { Studio } from "./studio.js";
import { recordAutoUsage } from "./domains/usage.js";
import { resolveCli } from "./managed.js";

export interface UsageReading {
  percent_remaining: number | null; // 5-hour window, % LEFT
  weekly_percent_remaining: number | null; // weekly window, % LEFT
  reset_at: string | null;
  weekly_reset_at: string | null;
  limit_reached: boolean;
}

const left = (usedFraction0to100: number) => Math.max(0, Math.min(100, Math.round((100 - usedFraction0to100) * 10) / 10));
const iso = (epochSeconds: unknown) => (typeof epochSeconds === "number" && epochSeconds > 0 ? new Date(epochSeconds * 1000).toISOString() : null);

/** Claude's `rate_limit_event.rate_limit_info` → a reading. Utilization is a 0–1 fraction USED. */
export function parseClaudeRateLimit(info: any): UsageReading | null {
  if (!info || typeof info !== "object") return null;
  const w = info.unifiedWindows ?? {};
  const five = w.five_hour ?? (info.rateLimitType === "five_hour" ? info : null);
  const week = w.seven_day ?? (info.rateLimitType === "seven_day" ? info : null);
  if (!five && !week) return null;
  const pct = (x: any) => (x && typeof x.utilization === "number" ? left(x.utilization * 100) : null);
  return {
    percent_remaining: pct(five),
    weekly_percent_remaining: pct(week),
    reset_at: iso(five?.resetsAt),
    weekly_reset_at: iso(week?.resetsAt),
    limit_reached: info.status === "rejected" || five?.status === "rejected" || week?.status === "rejected",
  };
}

/** Codex's `account/rateLimits/read` result → a reading. Windows are told apart by their length. */
export function parseCodexRateLimits(result: any): UsageReading | null {
  const rl = result?.rateLimits;
  if (!rl) return null;
  const r: UsageReading = { percent_remaining: null, weekly_percent_remaining: null, reset_at: null, weekly_reset_at: null, limit_reached: false };
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || typeof w.usedPercent !== "number") continue;
    if ((w.windowDurationMins ?? 0) <= 600) {
      r.percent_remaining = left(w.usedPercent);
      r.reset_at = iso(w.resetsAt);
    } else {
      r.weekly_percent_remaining = left(w.usedPercent);
      r.weekly_reset_at = iso(w.resetsAt);
    }
  }
  r.limit_reached = result.ordinaryUsageAllowed === false || !!rl.rateLimitReachedType;
  return r;
}

export function recordReading(s: Studio, agent: AgentId, reading: UsageReading | null, note: string) {
  if (!reading) return null;
  return recordAutoUsage(s, { agent_id: agent, ...reading, note });
}

/** Asks Codex's local app server for the account's limits. No model call, no usage spent. */
export function readCodexUsage(timeoutMs = 20_000): Promise<UsageReading | null> {
  return new Promise((resolve, reject) => {
    const cli = resolveCli("codex");
    if (!cli) return resolve(null);
    const p = spawn(cli.cmd, [...cli.pre, "app-server"], { windowsHide: true });
    let buf = "";
    let settled = false;
    const finish = (v: UsageReading | null, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      p.kill();
      err ? reject(err) : resolve(v);
    };
    const send = (o: unknown) => p.stdin?.write(JSON.stringify(o) + "\n");
    p.stdout?.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("{")) continue;
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (m.id === 2) {
          if (m.error) finish(null, new Error(m.error.message ?? "rate limit read failed"));
          else finish(parseCodexRateLimits(m.result));
        }
      }
    });
    p.on("error", (e) => finish(null, e));
    p.on("close", () => finish(null));
    const timer = setTimeout(() => finish(null, new Error("Codex didn't answer in time")), timeoutMs);
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "brimtail-studio", title: "Brimtail Studio", version: "0.1.0" } } });
  });
}

/**
 * Claude only reports its limits alongside a reply, so a manual refresh sends one tiny prompt
 * (a sliver of usage). Managed runs report them for free.
 */
export function readClaudeUsage(timeoutMs = 90_000): Promise<UsageReading | null> {
  return new Promise((resolve) => {
    const cli = resolveCli("claude");
    if (!cli) return resolve(null);
    const p = spawn(cli.cmd, [...cli.pre, "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config"], {
      cwd: os.tmpdir(),
      windowsHide: true,
    });
    let out = "";
    p.stdout?.on("data", (d) => (out += d));
    p.stdin?.end("Reply with exactly: OK");
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.on("close", () => {
      clearTimeout(timer);
      resolve(claudeReadingFromStream(out));
    });
    p.on("error", () => resolve(null));
  });
}

/** The last rate-limit event in a Claude stream-json transcript. */
export function claudeReadingFromStream(out: string): UsageReading | null {
  let reading: UsageReading | null = null;
  for (const l of out.split(/\r?\n/)) {
    if (!l.includes('"rate_limit_event"')) continue;
    try {
      reading = parseClaudeRateLimit(JSON.parse(l).rate_limit_info) ?? reading;
    } catch {}
  }
  return reading;
}

/** Checks Codex's usage now and every 10 minutes (free). Returns a stop function. */
export function startUsagePolling(s: Studio, everyMs = 10 * 60_000) {
  const tick = () => {
    if (!resolveCli("codex")) return;
    readCodexUsage()
      .then((r) => recordReading(s, "codex", r, "read automatically from Codex"))
      .catch(() => {});
  };
  const first = setTimeout(tick, 5_000);
  const t = setInterval(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(t);
  };
}

/** Minutes east of UTC that `tz` is at the instant `at`. */
function tzOffsetMin(tz: string, at: Date): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at.getTime()) / 60_000;
}

/**
 * Reads the reset time out of a limit message such as "You've hit your 5-hour limit · resets 1:50pm
 * (America/New_York)", or Codex's "try again at 10:38 PM". Returns `{ at, justPassed }`: `justPassed` means that time was moments
 * ago (the run hit the limit right at its reset), so the next try should simply come a little later.
 * Null when there's no recognisable time.
 */
export function parseResetFromText(text: string, now = new Date()): { at: string; justPassed: boolean } | null {
  const m = /(?:resets?|try again)\s+(?:at\s+)?(\d{1,2})(?!\d)(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([A-Za-z_]+\/[A-Za-z_\/]+|UTC)\))?/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  let tz = m[4] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { tzOffsetMin(tz, now); } catch { tz = "UTC"; }
  const candidates: number[] = [];
  for (const dayShift of [-1, 0, 1]) {
    const off = tzOffsetMin(tz, now);
    const local = new Date(now.getTime() + off * 60_000);
    const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + dayShift, h, min) - off * 60_000;
    candidates.push(guess - (tzOffsetMin(tz, new Date(guess)) - off) * 60_000); // daylight-saving edge
  }
  const JUST = 15 * 60_000;
  const recent = candidates.find((t) => t <= now.getTime() && now.getTime() - t <= JUST);
  if (recent !== undefined) return { at: new Date(recent).toISOString(), justPassed: true };
  const next = candidates.filter((t) => t > now.getTime()).sort((a, b) => a - b)[0];
  return next === undefined ? null : { at: new Date(next).toISOString(), justPassed: false };
}
