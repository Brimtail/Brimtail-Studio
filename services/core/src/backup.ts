// Backups of the whole studio database, kept on this PC in <data folder>\backups.
//   - automatic: once a day when the app starts (the last 10 are kept)
//   - manual: "Back up now" in Settings
//   - before-import: before a chat is imported, updated or removed (the last 5 are kept)
//   - before-restore: taken automatically right before a restore, so a restore can be undone
// A restore can't swap the database while it's open, so it is scheduled and applied on the next start.
import fs from "node:fs";
import path from "node:path";
import { invalid, notFound } from "./errors.js";
import type { Studio } from "./studio.js";

export interface BackupFile {
  name: string;
  kind: "auto" | "manual" | "before-restore" | "before-upgrade" | "before-import";
  size: number;
  created_at: string;
}

const NAME_RE = /^(auto|manual|before-restore|before-upgrade|before-import)-\d{8}-\d{6}\.sqlite$/;
const KEEP_AUTO = 10;
const PENDING = "restore-pending.json";

export const backupDir = (dataDir: string) => path.join(dataDir, "backups");

function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function listBackups(s: Studio): BackupFile[] {
  const dir = backupDir(s.dataDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => NAME_RE.test(f))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      const kind: BackupFile["kind"] = f.startsWith("before-upgrade") ? "before-upgrade" : f.startsWith("before-import") ? "before-import" : f.startsWith("before-restore") ? "before-restore" : (f.split("-")[0] as BackupFile["kind"]);
      return { name: f, kind, size: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** A consistent copy of the live database (VACUUM INTO works while the app is running). */
export function createBackup(s: Studio, kind: BackupFile["kind"] = "manual"): BackupFile {
  const dir = backupDir(s.dataDir);
  fs.mkdirSync(dir, { recursive: true });
  let name = `${kind}-${stamp()}.sqlite`;
  for (let i = 1; fs.existsSync(path.join(dir, name)); i++) name = `${kind}-${stamp(new Date(Date.now() + i * 1000))}.sqlite`;
  const file = path.join(dir, name);
  s.db.run(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  if (kind === "auto") prune(dir, "auto-", KEEP_AUTO);
  if (kind === "before-import") prune(dir, "before-import-", 5);
  s.log({ actor: "user", sessionId: null }, null, "backup.create", null, { name, kind });
  return listBackups(s).find((b) => b.name === name)!;
}

function prune(dir: string, start: string, keep: number) {
  const old = fs.readdirSync(dir).filter((f) => f.startsWith(start) && NAME_RE.test(f)).sort().reverse();
  for (const f of old.slice(keep)) fs.rmSync(path.join(dir, f), { force: true });
}

/** Before the database is upgraded (new version of Brimtail): a copy of it as it was. */
export function backupBeforeUpgrade(dataDir: string, raw: { exec(sql: string): void }) {
  const dir = backupDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `before-upgrade-${stamp()}.sqlite`);
  if (fs.existsSync(file)) return;
  try {
    raw.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (e) {
    fs.rmSync(file, { force: true }); // half a copy is no backup
    throw e;
  }
}

/** Called at startup: one automatic backup per day. */
export function dailyBackup(s: Studio) {
  const last = listBackups(s).find((b) => b.kind === "auto");
  if (last && Date.now() - Date.parse(last.created_at) < 24 * 3_600_000) return null;
  return createBackup(s, "auto");
}

function checkName(s: Studio, name: string) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw invalid("Unknown backup");
  if (!fs.existsSync(path.join(backupDir(s.dataDir), name))) throw notFound("Backup not found");
}

/** Saves the current state first, then schedules the restore for the next start. */
export function scheduleRestore(s: Studio, name: string): { scheduled: string; safety_backup: string } {
  checkName(s, name);
  const safety = createBackup(s, "before-restore");
  fs.writeFileSync(path.join(s.dataDir, PENDING), JSON.stringify({ name, requested_at: new Date().toISOString() }));
  s.notify(null, "approval_required", "Restore ready: close and reopen Brimtail Studio", `It will restore ${name}. Your current data was saved first as ${safety.name}.`, "warning");
  return { scheduled: name, safety_backup: safety.name };
}

export function cancelRestore(s: Studio) {
  fs.rmSync(path.join(s.dataDir, PENDING), { force: true });
  return { ok: true };
}

export function pendingRestore(s: Studio): string | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(s.dataDir, PENDING), "utf8")).name ?? null;
  } catch {
    return null;
  }
}

export function deleteBackup(s: Studio, name: string) {
  checkName(s, name);
  fs.rmSync(path.join(backupDir(s.dataDir), name), { force: true });
  return { ok: true };
}

/** Before the database is opened: apply a scheduled restore, if any. Returns the restored name. */
export function applyPendingRestore(dataDir: string): string | null {
  const marker = path.join(dataDir, PENDING);
  if (!fs.existsSync(marker)) return null;
  let name: string | null = null;
  try {
    name = JSON.parse(fs.readFileSync(marker, "utf8")).name;
  } catch {}
  fs.rmSync(marker, { force: true });
  if (!name || !NAME_RE.test(name)) return null;
  const src = path.join(backupDir(dataDir), name);
  if (!fs.existsSync(src)) return null;
  const db = path.join(dataDir, "studio.sqlite");
  for (const f of [`${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
  fs.copyFileSync(src, db);
  return name;
}
