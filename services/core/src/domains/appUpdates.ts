// Is there a newer Brimtail Studio? Its public GitHub page lists the released versions. Brimtail asks GitHub
// for the newest one (nothing about you or your projects is sent) and shows it at the top of the
// window. Downloading and installing is always yours to do. Your data isn't part of the program: it
// stays in the data folder, and a backup is made before a new version changes the database.
import { spawn } from "node:child_process";
import type { AppUpdate } from "@brimtail/shared-types";
import { now } from "../db.js";
import { forbidden, invalid } from "../errors.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { isOlder, versionOf } from "./cliUpdates.js";

/** This version of Brimtail Studio (the same number as in tauri.conf.json). */
export const APP_VERSION = "1.0.0";
/** "owner/name" of Brimtail's page on GitHub. Empty = no page: no button, and nothing is checked. */
export const GITHUB_REPO = "Brimtail/Brimtail-Studio";
const EVERY_MS = 6 * 3_600_000;
const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

interface Found { version: string; page: string }
export type Latest = (repo: string) => Promise<Found | null>;

const fromGitHub: Latest = async (repo) => {
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/vnd.github+json", "user-agent": "brimtail-studio" },
    });
    if (!r.ok) return null; // no release yet, or GitHub is busy
    const j = (await r.json()) as { tag_name?: string; html_url?: string };
    const version = versionOf(j.tag_name);
    // Only a page of this very repository is ever opened.
    return version ? { version, page: j.html_url?.startsWith(`https://github.com/${repo}/releases/`) ? j.html_url : `https://github.com/${repo}/releases/latest` } : null;
  } catch {
    return null; // offline: tried again later
  }
};

let state: { latest: string | null; page: string | null; checked_at: string | null } = { latest: null, page: null, checked_at: null };
let repoName = process.env.BRIMTAIL_GITHUB_REPO || GITHUB_REPO;
/** For tests: another page, and nothing found yet. */
export function useRepo(name: string) {
  repoName = name;
  state = { latest: null, page: null, checked_at: null };
}
const repo = () => (REPO_RE.test(repoName) ? repoName : null);

export const appUpdate = (): AppUpdate => ({
  version: APP_VERSION,
  repo: repo(),
  latest: state.latest,
  available: isOlder(APP_VERSION, state.latest),
  checked_at: state.checked_at,
});

/** Looks once. A new version gives one bell notice, ever. */
export async function checkAppUpdate(s: Studio, latest: Latest = fromGitHub): Promise<AppUpdate> {
  const r = repo();
  if (!r) return appUpdate();
  const found = await latest(r);
  if (found) state = { latest: found.version, page: found.page, checked_at: now() };
  const u = appUpdate();
  if (u.available) {
    const title = `Brimtail Studio ${u.latest} is out`;
    if (!s.db.get("SELECT 1 FROM notifications WHERE title = ?", title))
      s.notify(null, "milestone", title, `You have ${APP_VERSION}. The GitHub button at the top opens the download page. Your projects, memories and settings stay.`, "info");
  }
  s.emit({ topic: "updates", project_id: null });
  return u;
}

/** Opens Brimtail's own GitHub page in your browser: the new version's page when there is one. */
export function openAppPage(a: Actx = USER, open: (url: string) => void = openInBrowser) {
  if (a.actor !== "user") throw forbidden("Only the user opens pages in their browser");
  const r = repo();
  if (!r) throw invalid("Brimtail Studio has no GitHub page yet");
  const url = appUpdate().available && state.page ? state.page : `https://github.com/${r}`;
  open(url);
  return { url };
}

export function openInBrowser(url: string) {
  spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { windowsHide: true, detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

/** Checked shortly after start, then every 6 hours, unless you switched it off in Settings. */
export function startAppUpdateChecks(s: Studio): () => void {
  const go = () => void (s.getSettings().check_updates && checkAppUpdate(s).catch((e) => console.error("[core] Brimtail update check:", e)));
  const first = setTimeout(go, 15_000);
  const timer = setInterval(go, EVERY_MS);
  first.unref();
  timer.unref();
  return () => (clearTimeout(first), clearInterval(timer));
}
