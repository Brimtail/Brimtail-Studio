// Processes Brimtail starts (preview servers, agent CLIs) and everything they launch: tracked with their
// start times, ended completely (and waited for) on Stop or when Brimtail closes, and cleaned up on the
// next start if they outlived a crash. Only processes whose start time matches the record are ever
// touched, so a reused process number can't hit something else.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";

export interface Proc {
  pid: number;
  ppid: number;
  created: string;
  name: string;
}

/** Every process on the machine with its parent and start time (Windows; empty elsewhere). */
export function listProcesses(): Promise<Proc[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  return new Promise((resolve) =>
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToString('o'),$_.Name }"],
      { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (err, out) => {
        if (err) return resolve([]);
        resolve(
          String(out)
            .split(/\r?\n/)
            .map((l) => l.trim().split("|"))
            .filter((x) => x.length === 4 && /^\d+$/.test(x[0]))
            .map(([pid, ppid, created, name]) => ({ pid: Number(pid), ppid: Number(ppid), created, name })),
        );
      },
    ),
  );
}

/** Adds a process and everything it has launched so far to `known` (pid -> start time). */
export async function trackTree(root: number, known: Map<number, string>): Promise<void> {
  const all = await listProcesses();
  const self = all.find((x) => x.pid === root);
  if (!self) return;
  if (!known.has(root)) known.set(root, self.created);
  let grew = true;
  while (grew) {
    grew = false;
    for (const x of all)
      if (known.has(x.ppid) && !known.has(x.pid) && x.created >= self.created) {
        known.set(x.pid, x.created);
        grew = true;
      }
  }
}

/** Ends these processes and their children now, and waits for it (so closing Brimtail can't cut it short). */
export function killPids(pids: number[]) {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (!list.length) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", ...list.flatMap((p) => ["/PID", String(p)])], { windowsHide: true, timeout: 10_000 });
  else
    for (const p of list)
      try {
        process.kill(p, "SIGTERM");
      } catch {}
}

/** A file listing the processes of what's running now, so the next start can clean up after a crash. */
export class ProcFile {
  private groups = new Map<string, Map<number, string>>();
  constructor(private file: string) {}
  set(key: string, pids: Map<number, string>) {
    this.groups.set(key, pids);
    this.save();
  }
  remove(key: string) {
    this.groups.delete(key);
    this.save();
  }
  private save() {
    const list = [...this.groups.values()].flatMap((m) => [...m].map(([pid, created]) => ({ pid, created })));
    try {
      fs.writeFileSync(this.file, JSON.stringify(list));
    } catch {}
  }
}

/** Stops processes listed in this file that are still running with the same start time. Returns how many. */
export async function cleanupLeftovers(file: string): Promise<number> {
  let saved: { pid: number; created: string }[] = [];
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return 0;
  }
  if (!Array.isArray(saved) || !saved.length) return 0;
  const alive = new Map((await listProcesses()).map((x) => [x.pid, x.created]));
  const stale = saved.filter((x) => alive.get(x.pid) === x.created).map((x) => x.pid);
  killPids(stale);
  try {
    fs.writeFileSync(file, "[]");
  } catch {}
  return stale.length;
}
