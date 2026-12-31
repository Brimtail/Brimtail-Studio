import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MIGRATIONS } from "./migrations.js";

export type Row = Record<string, SQLInputValue>;

/** Why Brimtail can't open, in words for the user: the window shows it. */
export class StartError extends Error {}

export class Db {
  readonly raw: DatabaseSync;
  private txDepth = 0;

  constructor(file: string, opts: { beforeMigrate?: (raw: DatabaseSync, pending: number) => void } = {}) {
    const existed = file !== ":memory:" && fs.existsSync(file);
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec("PRAGMA journal_mode = WAL;");
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.raw.exec("PRAGMA busy_timeout = 5000;");
    this.migrate(existed ? opts.beforeMigrate : undefined);
  }

  private migrate(before?: (raw: DatabaseSync, pending: number) => void) {
    this.raw.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    );
    const applied = new Set(
      (this.raw.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map((r) => r.version),
    );
    // An older Brimtail doesn't know what a newer one saved, so it leaves it alone.
    const newest = Math.max(...MIGRATIONS.map((m) => m.version));
    if ([...applied].some((v) => v > newest)) {
      this.raw.close();
      throw new StartError("Your Brimtail data was saved by a newer version of Brimtail Studio, so this older one won't open it. Nothing was changed. Install the newest version and open it again.");
    }
    const pending = MIGRATIONS.filter((m) => !applied.has(m.version));
    // An upgrade is about to change an existing database: let the caller save a copy first.
    if (pending.length && applied.size && before) {
      try {
        before(this.raw, pending.length);
      } catch (e: any) {
        this.raw.close();
        throw new StartError(`Brimtail couldn't save a copy of your data before updating it, so it stopped. Nothing was changed. Make some free space on your disk and open Brimtail again. (${String(e?.message ?? e)})`);
      }
    }
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      this.tx(() => {
        this.raw.exec(m.sql);
        this.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", m.version, m.name, now());
      });
    }
  }

  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }
  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }
  run(sql: string, ...params: SQLInputValue[]) {
    return this.raw.prepare(sql).run(...params);
  }

  /** Runs fn atomically. Nested calls join the outer transaction via savepoints. */
  tx<T>(fn: () => T): T {
    const sp = `sp_${this.txDepth}`;
    this.raw.exec(this.txDepth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const out = fn();
      this.txDepth--;
      this.raw.exec(this.txDepth === 0 ? "COMMIT" : `RELEASE ${sp}`);
      return out;
    } catch (e) {
      this.txDepth--;
      this.raw.exec(this.txDepth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }

  close() {
    this.raw.close();
  }
}

export const now = () => new Date().toISOString();
export const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

export const json = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};
