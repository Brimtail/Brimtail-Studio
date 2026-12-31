// Entry point of the studio core service. Started by the desktop app (or scripts/dev.mjs).
//   BRIMTAIL_ADMIN_SECRET  required; random per launch, given to the UI only
//   BRIMTAIL_DATA_DIR      default %LOCALAPPDATA%\BrimtailStudio (outside the repo)
//   BRIMTAIL_PORT          default 0 = pick a free port
import { startChatRecords } from "./domains/chatRecords.js";
import { startVaultUpkeep } from "./domains/vault.js";
import { syncAllToLibrary } from "./domains/library.js";
import { ensureRuleSets } from "./domains/ruleSets.js";
import { rescanSkills } from "./domains/skills.js";
import "./rulesFile.js"; // keeps rules files current when a rule set changes
import { cleanupLeftoverBridges, stopAllBridges } from "./bridges.js";
import { cleanupComputer } from "./computer.js";
import { PowerShellHost, setWindowHost } from "./windowHelper.js";
import { startEmbeddings } from "./embeddings.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_IDS } from "@brimtail/shared-types";
import { Db, StartError } from "./db.js";
import { addToolFolders } from "./tools.js";
import { connectCommand } from "./chatImport/connect.js";
import { pointToProjectFolder } from "./chatImport/notes.js";
import { Studio } from "./studio.js";
import { startServer } from "./server.js";
import { startAppUpdateChecks } from "./domains/appUpdates.js";
import { killAllProcesses } from "./domains/workspace.js";
import { setAgentSessionsStatus } from "./domains/projects.js";
import { cleanupLeftoverAgents, getCoordinator, ManagedCoordinator, markInterruptedRuns, setCoordinator } from "./managed.js";
import { pauseOnLaunch } from "./domains/pause.js";
import { startUsagePolling } from "./usageReaders.js";
import { applyPendingRestore, backupBeforeUpgrade, dailyBackup } from "./backup.js";
import { startUpdateChecks } from "./domains/cliUpdates.js";
import { forgetRemovedTools } from "./domains/integrations.js";
import { stopSignIn } from "./domains/signIn.js";
import { startScheduler } from "./domains/jobs.js";
import { refreshDetected } from "./cliIntrospect.js";
import { cleanupWorkers } from "./workers.js";
import { closeAllBrowsers, closeIdleBrowsers, setBrowserHost, setCorePort, shellHost } from "./testBrowser.js";
import { cleanupLeftoverPreviews, stopAllPreviews } from "./domains/preview.js";

export function defaultDataDir() {
  const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "BrimtailStudio");
}

async function main() {
  // The command shown when connecting a chat: adds the connection to that chat's folder and ends.
  if (process.argv[2] === "--connect") process.exit(connectCommand(process.argv[3] ?? ""));
  const secret = process.env.BRIMTAIL_ADMIN_SECRET;
  if (!secret) {
    console.error("BRIMTAIL_ADMIN_SECRET is required");
    process.exit(2);
  }
  // Everything Brimtail starts (agents, terminals, servers) gets a copy of these settings: never the key.
  delete process.env.BRIMTAIL_ADMIN_SECRET;
  addToolFolders(); // where npm, Claude Code and Codex are, also on a PC that never had Node.js
  const dataDir = path.resolve(process.env.BRIMTAIL_DATA_DIR ?? defaultDataDir());
  fs.mkdirSync(dataDir, { recursive: true });
  // A restore chosen in Settings is applied here, before the database is opened.
  const restored = applyPendingRestore(dataDir);
  // A new version of Brimtail may upgrade the database: a copy of it is saved first (Settings → Backups).
  let closing = false;
  const db = new Db(path.join(dataDir, "studio.sqlite"), { beforeMigrate: (raw) => backupBeforeUpgrade(dataDir, raw) });
  const studio = new Studio(db, dataDir);
  if (restored) studio.notify(null, "milestone", "Backup restored", `Brimtail Studio is now running from ${restored}.`, "success");
  try {
    dailyBackup(studio);
  } catch (e) {
    console.error("[core] daily backup failed:", e);
  }
  // Sessions are never silently "online" after a restart; they show real activity only once they call in.
  setAgentSessionsStatus(studio, null, "offline");
  // Managed mode: wakes agents when something arrives for them (only in projects where it's switched on).
  cleanupWorkers(studio); // workers that were running: their access goes, their work goes back
  markInterruptedRuns(studio);
  cleanupComputer(studio); // what you agreed to once is over
  if (process.platform === "win32") setWindowHost(new PowerShellHost(path.join(dataDir, "guard")));
  pauseOnLaunch(studio); // nothing runs until you press Resume
  void cleanupLeftoverPreviews(studio).catch(() => 0); // servers that outlived the last session
  void cleanupLeftoverAgents(studio).catch(() => 0); // agent runs that outlived a crash
  void cleanupLeftoverBridges(dataDir).catch(() => 0); // Blender/Roblox servers that outlived a crash
  startEmbeddings(studio); // semantic search: keeps memory fingerprints current (only if the model is there)
  startChatRecords(studio); // every chat you write in gets a record in the vault, kept up to date
  ensureRuleSets(studio); // Base, Roblox game, Web, App, 3D art, Docs (your edits are kept)
  void rescanSkills(studio, () => closing).catch((e) => console.error("[core] skill check:", e)); // the safety check got better: old results are redone
  startVaultUpkeep(studio); // today's journal, and the optional Markdown folder copy
  try {
    syncAllToLibrary(studio); // every memory is also in the shared library (auto-fill, on by default)
  } catch (e) {
    console.error("[core] library auto-fill:", e);
  }
  try {
    pointToProjectFolder(studio); // memories of connected chats name the folder the work happens in now
  } catch (e) {
    console.error("[core] connected chats' folders:", e);
  }
  setCoordinator(new ManagedCoordinator(studio).start());
  // Codex's real usage is read every 10 minutes from its own app server (free, no model call).
  startUsagePolling(studio);
  // Is a newer Claude Code or Codex out? (npm's public version number; updating is the user's click.)
  startUpdateChecks(studio);
  forgetRemovedTools(studio);
  // Is a newer Brimtail Studio out? (its public GitHub page, once there is one)
  startAppUpdateChecks(studio);
  // Scheduled jobs (snapshots, tests, audits, backups, agent messages): checked every 30 seconds.
  startScheduler(studio);
  // What each agent has installed (names only), until their next run reports it directly.
  try {
    refreshDetected(studio);
  } catch {}

  // The agents' test browser lives in the desktop app's window; it's reached over our own pipes.
  if (process.env.BRIMTAIL_TEST_BROWSER === "1") {
    setBrowserHost(shellHost(process.stdin, process.stdout));
    setInterval(() => closeIdleBrowsers(studio), 60_000).unref();
  }

  const handle = await startServer(studio, { adminSecret: secret, port: Number(process.env.BRIMTAIL_PORT ?? 0) });
  setCorePort(handle.port);
  // The installer reads this file to warn you when agents are working while it wants to update Brimtail.
  const daemon = path.join(dataDir, "daemon.json");
  const working = () => AGENT_IDS.some((a) => !!getCoordinator()?.runningProjects(a).length);
  let said = working();
  const tell = () => {
    fs.writeFileSync(`${daemon}.new`, JSON.stringify({ port: handle.port, pid: process.pid, started_at: started, agents_working: said }));
    fs.renameSync(`${daemon}.new`, daemon);
  };
  const started = new Date().toISOString();
  // Only the port is written to disk (for the MCP shim). Never the secret.
  tell();
  setInterval(() => {
    if (said === working()) return;
    said = !said;
    try {
      tell();
    } catch {} // being read right now: the next change writes it again
  }, 2000).unref();
  console.log(`BRIMTAIL_READY ${handle.port}`);

  const shutdown = async () => {
    if (closing) return;
    closing = true;
    // Agents first: a checkpoint of where each working one was, then its run is stopped and waited for.
    try {
      getCoordinator()?.shutdown();
      stopAllBridges(studio);
    } catch {}
    closeAllBrowsers();
    setWindowHost(null);
    stopAllPreviews();
    killAllProcesses(); // commands you started in Terminal
    stopSignIn();
    await handle.close();
    db.close();
    try {
      fs.unlinkSync(path.join(dataDir, "daemon.json"));
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.env.BRIMTAIL_EXIT_ON_STDIN_CLOSE === "1") {
    process.stdin.on("end", shutdown);
    process.stdin.on("close", shutdown);
    process.stdin.resume();
  }
}

main().catch((e) => {
  console.error("[core] failed to start:", e);
  // The window shows this line instead of a general message.
  if (e instanceof StartError) console.log(`BRIMTAIL_ERROR ${e.message.replace(/\s+/g, " ")}`);
  process.exit(1);
});
