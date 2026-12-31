// The programs Brimtail runs besides itself: which Node.js, and where Claude Code and Codex may live.
import fs from "node:fs";
import path from "node:path";

/** Brimtail runs on the Node.js its installer added just for it (nothing else on the PC knows that one). */
const ownNode = () => process.env.BRIMTAIL_OWN_NODE === "1";

/** What another program (Claude's or Codex's app, your terminal) has to run to get Node.js. */
export const nodeCommand = () => (ownNode() ? process.execPath : "node");

/** The folders npm and the official installers put command-line tools in. */
export function toolFolders(): string[] {
  const home = process.env.USERPROFILE ?? "";
  return [path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "npm"), path.join(home, ".local", "bin")];
}

/**
 * On a PC that never had Node.js, Windows doesn't know these folders: Brimtail adds them for itself and
 * what it starts. They go last, so anything you installed yourself comes first.
 */
export function addToolFolders() {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const have = (process.env[key] ?? "").split(path.delimiter).filter(Boolean);
  const known = new Set(have.map((p) => p.replace(/[\\/]+$/, "").toLowerCase()));
  const more = [...toolFolders(), ...(ownNode() ? [path.dirname(process.execPath)] : [])].filter((p) => !known.has(p.toLowerCase()));
  process.env[key] = [...have, ...more].join(path.delimiter);
}

/** A program (.exe) in one of the folders Windows looks in. */
export function findExe(name: string): string | null {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  for (const dir of [...(process.env[key] ?? "").split(path.delimiter), ...toolFolders()]) {
    if (!dir) continue;
    const file = path.join(dir.replace(/^"|"$/g, ""), `${name}.exe`);
    // Windows' own app shortcuts can't be started like a normal program.
    if (!/\\WindowsApps\\/i.test(file) && fs.existsSync(file)) return file;
  }
  return null;
}
