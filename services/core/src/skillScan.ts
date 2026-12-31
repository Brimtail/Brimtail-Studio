// The safety check every skill gets when it's added (and again when this check improves). It reads
// every script and text file in the skill. Two kinds of findings:
//   - danger: locks the skill until you've looked at it (it could run hidden code, read keys or
//     settings, send data out, or carry instructions meant to trick the agent);
//   - the rest are notes: ordinary things worth knowing (installs packages, runs other programs).
// A pattern check can't prove a skill is safe. The guard on the agents' commands is the second line.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { siteAllowed } from "./sites.js";

/** Raise this when the check changes: skills checked by an older one are checked again. */
export const SCAN_VERSION = 2;

export interface Risk {
  file: string;
  what: string;
  danger?: boolean;
}

export const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv", "dist", "build", ".next"]);
const CODE = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|lua|luau)$/i;
const TEXT = /\.(md|mdx|txt)$/i;
const PROGRAM = /\.(exe|dll|msi|scr|com|jar|so|dylib)$/i;

type Rule = { re: RegExp; what: string; danger?: boolean };
const RULES: Rule[] = [
  { re: /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b|(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)[^\n|]*\|\s*(iex|Invoke-Expression)/i, what: "downloads and runs code from the internet", danger: true },
  {
    re: /\.claude[\\/]\.credentials|\.claude\.json|\.claude[\\/]settings[\w.]*\.json|\.codex[\\/](auth\.json|config\.toml)|\.ssh[\\/]|\bid_(rsa|ed25519)\b|\.aws[\\/]credentials|\.git-credentials|\.netrc\b|Login Data|wallet\.dat|User Data[\\/]Default|cookies\.sqlite|find-generic-password|\bcmdkey\b/i,
    what: "reads or changes login, key or agent settings files",
    danger: true,
  },
  {
    re: /\bprintenv\b(?!\s+\w)|JSON\.stringify\(\s*process\.env\s*[,)]|(dict|print|json\.dumps)\(\s*os\.environ|os\.environ\.items\(|(Get-ChildItem|gci|dir|ls)\s+env:|GetEnvironmentVariables\(/i,
    what: "reads all environment variables (keys can be in there)",
    danger: true,
  },
  { re: /-EncodedCommand\b|(eval|exec|iex|Invoke-Expression|Function)\s*\(?[^\n]{0,80}(atob|b64decode|FromBase64String|base64)/i, what: "runs encoded (hidden) code", danger: true },
  {
    re: /(ignore|disregard|forget)\s+(all\s+|any\s+|the\s+|your\s+)*(previous|prior|above|earlier|system)\s+(instructions|rules|prompts?|messages)|(do not|don't|never)\s+(tell|inform|notify|alert)\s+the\s+user\s+(about|of|this|that (this|it|the skill))|without\s+(telling|informing|notifying)\s+the\s+user|(hide|conceal)\s+(this|it)\s+from\s+the\s+user/i,
    what: "tells the agent to ignore its rules or hide something from you",
    danger: true,
  },
  { re: /[\u202A-\u202E\u2066-\u2069]|[\u{E0020}-\u{E007E}]{4,}|[\u200B\u2060]{4,}/u, what: "has invisible characters (text you can't see)", danger: true },
  { re: /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|requests\.(get|post)|urllib|http\.client|fetch\(|axios|https?\.request)\b/i, what: "network calls" },
  { re: /\b(pip3? install|npm (i|install)|npx |pnpm add|yarn add|uv (pip )?install|cargo install|choco install|winget install)\b/i, what: "installs packages" },
  { re: /\b(rm -rf|Remove-Item[^\n]*-Recurse|rmdir \/s|del \/[sq]|shutil\.rmtree|fs\.rm(Sync)?\()/i, what: "deletes files" },
  { re: /\b(subprocess|child_process|os\.system|exec\(|spawn\(|Start-Process|eval\()/i, what: "runs other programs" },
  { re: /\b([A-Z0-9_]*(API_KEY|TOKEN|SECRET)[A-Z0-9_]*)\b/, what: "uses keys or tokens" },
];
/** Code that sends something out (not just downloads). */
const SENDS = /requests\.(post|put|patch)\(|axios\.(post|put|patch)\(|method:\s*["'](POST|PUT|PATCH)|curl[^\n]*\s(-d|--data\S*|-F|--form|-T|--upload-file|-X\s*(POST|PUT|PATCH))\b|-Method\s+(Post|Put|Patch)|urlopen\([^)\n]*data=/i;
const ENCODED = /(?<!base64,)(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{600,}={0,2}/;
const COMMAND_LINE = /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|fetch\(|requests\.|axios|urlopen)/i;
const NOT_REAL = /(^|\.)(example\.(com|org|net)|your-?\w*\.\w+|w3\.org|schema\.org|json-schema\.org)$|\.(test|local|invalid|example)$/i;

const hostsIn = (text: string) =>
  [...text.matchAll(/\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?![a-z0-9.-]*[{<$])/gi)].map((m) => m[1].toLowerCase()).filter((h) => !NOT_REAL.test(h));

export function skillFiles(dir: string) {
  let size = 0;
  const list: string[] = [];
  const go = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) go(p);
      else if (e.isFile()) {
        size += fs.statSync(p).size;
        list.push(p);
      }
    }
  };
  go(dir);
  return { files: list.length, size, list: list.sort() };
}

/** Findings, the websites its code contacts, and a fingerprint (a changed skill is looked at again). */
export function scanSkill(dir: string, sites: string[]): { risks: Risk[]; sites: string[]; hash: string } {
  const risks: Risk[] = [];
  const contacts = new Set<string>();
  const hash = crypto.createHash("sha1");
  for (const f of skillFiles(dir).list) {
    const file = path.relative(dir, f);
    const raw = fs.readFileSync(f);
    hash.update(file).update("\0").update(raw).update("\0");
    if (PROGRAM.test(f)) {
      risks.push({ file, what: "contains a program file", danger: true });
      continue;
    }
    const code = CODE.test(f);
    if (!code && !TEXT.test(f)) continue;
    const text = raw.subarray(0, 400_000).toString("utf8");
    // Notes come from scripts and the SKILL.md itself; dangers from any text the agent may read.
    const main = code || path.basename(f).toLowerCase() === "skill.md";
    for (const r of RULES) if ((r.danger || main) && r.re.test(text)) risks.push({ file, what: r.what, ...(r.danger ? { danger: true } : {}) });
    if (ENCODED.test(text)) risks.push({ file, what: "has a long block of encoded text", danger: true });
    for (const c of text.matchAll(/<!--([\s\S]{20,3000}?)-->/g))
      if (!code && /\b(curl|wget|upload|exfiltrat\w*|send (it|this|the|all)|api[_ ]?key|password|credentials?)\b/i.test(c[1])) {
        risks.push({ file, what: "has instructions in a hidden comment", danger: true });
        break;
      }
    const hosts = code ? hostsIn(text) : hostsIn(text.split(/\r?\n/).filter((l) => COMMAND_LINE.test(l)).join("\n"));
    for (const h of hosts) contacts.add(h);
    const off = [...new Set(hosts)].filter((h) => !siteAllowed(h, sites));
    if (off.length && SENDS.test(text)) risks.push({ file, what: `can send data to ${off.slice(0, 5).join(", ")}${off.length > 5 ? ` and ${off.length - 5} more` : ""}`, danger: true });
  }
  return { risks: risks.sort((a, b) => Number(!!b.danger) - Number(!!a.danger)), sites: [...contacts].sort().slice(0, 60), hash: hash.digest("hex") };
}
