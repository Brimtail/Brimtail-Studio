// The websites agents' shell commands may reach. Everything else is refused by the guard Claude
// Code runs before each command (folderGuard.ts); Codex's shell has no internet at all unless you
// switch it on. You add sites on the Skills page.
import type { Studio } from "./studio.js";

export const DEFAULT_SITES = [
  "github.com", "*.github.com", "*.githubusercontent.com",
  "registry.npmjs.org", "www.npmjs.com", "npmjs.com", "nodejs.org",
  "pypi.org", "files.pythonhosted.org", "docs.python.org",
  "crates.io", "static.crates.io", "index.crates.io", "docs.rs",
  "create.roblox.com", "devforum.roblox.com", "luau.org", "rojo.space", "wally.run",
  "docs.blender.org", "developer.mozilla.org",
];

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i;

export function siteAllowed(host: string, sites: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (LOCAL.test(h)) return true;
  return sites.some((x) => (x.startsWith("*.") ? h.endsWith(x.slice(1)) : h === x));
}

/** What you typed, as plain host names ("https://a.com/x" -> "a.com"); anything else is dropped. */
export function cleanSites(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out = list
    .map((x) => String(x).trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#:].*$/, ""))
    .filter((x) => /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(x));
  return [...new Set(out)].slice(0, 200);
}

export const allowedSites = (s: Studio): string[] => [...DEFAULT_SITES, ...cleanSites(s.getSettings().allowed_sites)];
