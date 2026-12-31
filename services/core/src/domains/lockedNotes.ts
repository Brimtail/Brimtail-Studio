// Locked notes: a memory's text encrypted with a password only you know (scrypt + AES-256-GCM).
// The password is never stored. Agents and search see that the note exists (its title), never its
// text; earlier versions of it, also in snapshots, are scrubbed when it's locked, so nothing readable is left behind.
import crypto from "node:crypto";
import { now } from "../db.js";
import { forbidden, invalid, notFound } from "../errors.js";
import type { Actx, Studio } from "../studio.js";
import { forgetMemory } from "./snapshots.js";

const PREFIX = "brimtail-locked:v1:";
export const LOCKED_PLACEHOLDER = "Locked note: only the user can open it.";

/** Whether this is the encrypted text of a locked note. */
export const isLockedText = (text: unknown) => typeof text === "string" && text.startsWith(PREFIX);

const key = (password: string, salt: Buffer) => crypto.scryptSync(password, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function encryptText(text: string, password: string): string {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(password, salt), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return PREFIX + [salt, iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(":");
}

export function decryptText(stored: string, password: string): string {
  if (!stored.startsWith(PREFIX)) throw invalid("This note isn't locked");
  const [salt, iv, tag, body] = stored.slice(PREFIX.length).split(":").map((x) => Buffer.from(x, "base64"));
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key(password, salt), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString("utf8");
  } catch {
    throw invalid("Wrong password");
  }
}

const userOnly = (a: Actx) => {
  if (a.actor !== "user") throw forbidden("Only the user can lock or open locked notes");
};
const checkPassword = (p: unknown) => {
  if (typeof p !== "string" || p.length < 4) throw invalid("Use a password of at least 4 characters");
  return p;
};
function row(s: Studio, projectId: string, id: string) {
  const r = s.db.get<any>("SELECT id, content, locked FROM memories WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Memory");
  return r;
}

/** Locks a note: encrypts its text and scrubs the readable copies in its history, search index and snapshots. */
export function lockMemory(s: Studio, projectId: string, id: string, password: string, a: Actx) {
  userOnly(a);
  const r = row(s, projectId, id);
  if (r.locked) throw invalid("This note is already locked");
  const enc = encryptText(r.content, checkPassword(password));
  s.db.tx(() => {
    s.db.run("UPDATE memories SET content = ?, locked = 1, updated_at = ? WHERE id = ?", enc, now(), id);
    s.db.run("UPDATE memory_revisions SET content = ? WHERE memory_id = ?", LOCKED_PLACEHOLDER, id);
    s.db.run("DELETE FROM memory_embeddings WHERE memory_id = ?", id);
    // Last: when a snapshot can't be cleaned, nothing above is kept and the user is told.
    forgetMemory(s, projectId, id);
  });
  s.log(a, projectId, "memory.lock", { type: "memory", id });
  s.emit({ topic: "memories", project_id: projectId });
  return { ok: true };
}

/** Shows a locked note's text to you (it stays locked). */
export function readLockedMemory(s: Studio, projectId: string, id: string, password: string, a: Actx) {
  userOnly(a);
  const r = row(s, projectId, id);
  if (!r.locked) throw invalid("This note isn't locked");
  return { content: decryptText(r.content, checkPassword(password)) };
}

/** Unlocks a note for good (its text becomes normal again). */
export function unlockMemory(s: Studio, projectId: string, id: string, password: string, a: Actx) {
  userOnly(a);
  const r = row(s, projectId, id);
  if (!r.locked) throw invalid("This note isn't locked");
  const text = decryptText(r.content, checkPassword(password));
  s.db.run("UPDATE memories SET content = ?, locked = 0, updated_at = ? WHERE id = ?", text, now(), id);
  s.log(a, projectId, "memory.unlock", { type: "memory", id });
  s.emit({ topic: "memories", project_id: projectId });
  return { ok: true };
}
