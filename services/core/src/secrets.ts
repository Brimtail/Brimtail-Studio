// The optional credential blocker is off by default.
// Turn it on in Settings to reject anything that looks
// like a credential in memories, messages, tasks, handoffs and checkpoints.

export const PATTERNS: { name: string; re: RegExp }[] = [
  { name: "private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "OpenAI-style API key", re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/ },
  { name: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "JSON web token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "Brimtail session token", re: /\bbts_[A-Za-z0-9_-]{20,}/ },
  { name: "bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/i },
  { name: "password assignment", re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s"']{6,}/i },
  { name: "connection string with credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i },
];

/** Returns the kind of credential found, or null. Always null while the blocker is switched off. */
export function findSecret(s: { getSettings(): { block_secrets: boolean } }, ...texts: (string | null | undefined)[]): string | null {
  if (!s.getSettings().block_secrets) return null;
  for (const t of texts) {
    if (!t) continue;
    for (const p of PATTERNS) if (p.re.test(t)) return p.name;
  }
  return null;
}
