// "Open in VS Code": opens a project file (at a line) or the project folder in VS Code, using its
// `code` command. Only paths inside the project's own folder; you trigger it, never an agent.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { invalid } from "../errors.js";
import type { Studio } from "../studio.js";
import { getProject } from "./projects.js";

export function openInVsCode(s: Studio, projectId: string, rel?: string, line?: number) {
  const p = getProject(s, projectId);
  if (!p.root_path) throw invalid("This project has no folder. Link one in Projects first.");
  const root = path.resolve(p.root_path);
  const full = path.resolve(root, rel ?? ".");
  const inside = path.relative(root, full);
  if (inside.startsWith("..") || path.isAbsolute(inside)) throw invalid("Only files inside the project folder can be opened");
  if (!fs.existsSync(full)) throw invalid("That file doesn't exist any more");
  // Characters cmd.exe would treat specially can't be passed safely: refuse them rather than guess.
  if (/["%^&|<>]/.test(full)) throw invalid("That path has characters VS Code can't be opened with from here");
  if (process.platform === "win32") {
    const found = spawnSync("where", ["code"], { windowsHide: true, timeout: 5000 });
    if (found.status !== 0)
      throw invalid("VS Code's `code` command wasn't found. Install VS Code, or in VS Code press Ctrl+Shift+P and run \"Shell Command: Install 'code' command in PATH\".");
    const target = line && Number.isInteger(line) && line > 0 ? `"${full}:${line}"` : `"${full}"`;
    const args = line && fs.statSync(full).isFile() ? `--goto ${target}` : `"${root}" ${fs.statSync(full).isFile() ? target : ""}`;
    spawn("cmd.exe", ["/d", "/s", "/c", `code ${args}`], { windowsHide: true, detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
  } else spawn("code", line ? ["--goto", `${full}:${line}`] : [full], { detached: true, stdio: "ignore" }).unref();
  s.log({ actor: "user", sessionId: null }, projectId, "vscode.open", null, { path: inside || "." });
  return { ok: true };
}
