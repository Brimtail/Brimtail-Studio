// Claude Code's and Codex's official npm packages, and what installing one looks like while it runs.
export const PKG: Record<string, string> = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex" };

export interface CliJob { finished_at: string | null; agent: string; action: "install" | "uninstall" | "update"; package: string; done: boolean; ok: boolean | null; lines: string[] }
