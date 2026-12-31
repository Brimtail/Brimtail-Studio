// Shared artifacts (C4): images, mockups, screenshots, logs, diffs, test results, documents.
// Each version's bytes are copied into <data folder>\artifacts\<project>\<artifact>\ so an older
// version can still be compared after the source file changes. Sources must be inside the
// project folder (or text the agent passes in). Agents can't approve their own versions.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentId, Artifact, ArtifactKind, ArtifactReview, ArtifactStatus } from "@brimtail/shared-types";
import { AGENT_IDS, ARTIFACT_KINDS } from "@brimtail/shared-types";
import { newId, now } from "../db.js";
import { forbidden, invalid, notFound } from "../errors.js";
import { findSecret } from "../secrets.js";
import { USER, type Actx, type Studio } from "../studio.js";
import { diffLines, compactDiff } from "../textDiff.js";
import { getProject } from "./projects.js";
import { completeReviewTasks, getTask } from "./tasks.js";
import { sendMessage } from "./messages.js";
import { safeResolve } from "./workspace.js";

const MAX_BYTES = 25 * 1024 * 1024;
const TEXT_PREVIEW = 200 * 1024;

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp",
  ".txt": "text/plain", ".log": "text/plain", ".md": "text/markdown", ".json": "application/json", ".diff": "text/x-diff", ".patch": "text/x-diff",
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".ts": "text/x-typescript", ".tsx": "text/x-typescript", ".py": "text/x-python",
  ".lua": "text/x-lua", ".luau": "text/x-lua", ".csv": "text/csv", ".xml": "application/xml", ".yaml": "text/yaml", ".yml": "text/yaml", ".pdf": "application/pdf",
};
const mimeOf = (name: string) => MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
export const isTextMime = (m: string) => m.startsWith("text/") || m === "application/json" || m === "application/xml" || m === "image/svg+xml";

const dirOf = (s: Studio, projectId: string, artifactId: string) => path.join(s.dataDir, "artifacts", projectId, artifactId);
const isAgent = (a: Actx) => (AGENT_IDS as readonly string[]).includes(a.actor);
/** Kinds that are usually evidence (no decision needed), unless the sharer says otherwise. */
const EVIDENCE_KINDS = new Set(["screenshot", "log", "diff", "test_result"]);
const other = (a: string): AgentId => (a === "codex" ? "claude" : "codex");

function rowToArtifact(r: any): Artifact {
  return { ...r, needs_review: r.needs_review === undefined ? true : !!r.needs_review };
}

export function getArtifact(s: Studio, projectId: string, id: string): Artifact {
  const r = s.db.get<any>("SELECT * FROM artifacts WHERE id = ? AND project_id = ?", id, projectId);
  if (!r) throw notFound("Artifact");
  const a = rowToArtifact(r);
  a.versions = s.db.all<any>("SELECT id, artifact_id, version, source_path, mime, size, sha1, note, created_by, created_at FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC", id);
  a.reviews = s.db.all<ArtifactReview>("SELECT id, artifact_id, version, reviewer, verdict, comment, created_at FROM artifact_reviews WHERE artifact_id = ? ORDER BY created_at DESC", id);
  return a;
}

export function listArtifacts(s: Studio, projectId: string, f: { task_id?: string; kind?: string; includeArchived?: boolean } = {}): Artifact[] {
  const where = ["project_id = ?"];
  const params: string[] = [projectId];
  if (f.task_id) (where.push("task_id = ?"), params.push(f.task_id));
  if (f.kind) (where.push("kind = ?"), params.push(f.kind));
  if (!f.includeArchived) where.push("status <> 'archived'");
  return s.db.all<any>(`SELECT * FROM artifacts WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT 500`, ...params).map(rowToArtifact);
}

function versionRow(s: Studio, projectId: string, artifactId: string, version?: number) {
  getArtifact(s, projectId, artifactId);
  const r = version
    ? s.db.get<any>("SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?", artifactId, version)
    : s.db.get<any>("SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC LIMIT 1", artifactId);
  if (!r) throw notFound("Artifact version");
  return r;
}

/** Reads one version's bytes from the data folder. */
export function versionBytes(s: Studio, projectId: string, artifactId: string, version?: number) {
  const r = versionRow(s, projectId, artifactId, version);
  const file = path.join(dirOf(s, projectId, artifactId), r.stored_name);
  if (!fs.existsSync(file)) throw notFound("The stored copy of this version is missing");
  return { row: r, file, bytes: fs.readFileSync(file) };
}

/**
 * Shares a new artifact, or a new version of an existing one (artifact_id). The source is a file
 * inside the project folder (path) or text (content + filename).
 */
export function shareArtifact(
  s: Studio,
  projectId: string,
  input: {
    artifact_id?: string;
    title?: string;
    kind?: ArtifactKind;
    task_id?: string | null;
    path?: string;
    content?: string;
    /** Raw bytes (base64), for files you attach in the chat. */
    data_base64?: string;
    filename?: string;
    /** A picture Brimtail's own test browser took for an agent. */
    from_browser?: boolean;
    note?: string;
    /** A chat attachment: no review needed, nobody is asked to review it. */
    attachment?: boolean;
    /** Who to ask for a review when you (the user) share it: an agent, or nobody. Agents always ask the other agent. */
    review_by?: AgentId | null;
    /** false = evidence for information (screenshots, logs, test output): stored and shown, no review request.
     *  Default: false for screenshots, logs, diffs and test results; true for everything else. */
    needs_review?: boolean;
  },
  a: Actx = USER,
): Artifact {
  const project = getProject(s, projectId);
  if ([!!input.path, input.content !== undefined, input.data_base64 !== undefined].filter(Boolean).length !== 1)
    throw invalid("Give either path (a file in the project folder) or content (text), not both");
  if (input.data_base64 !== undefined && isAgent(a) && !input.from_browser) throw forbidden("Agents share files by path or text content");
  if (input.review_by && !(AGENT_IDS as readonly string[]).includes(input.review_by)) throw invalid("review_by must be codex or claude");
  let bytes: Buffer;
  let sourcePath: string | null = null;
  let name: string;
  if (input.path) {
    if (!project.root_path) throw invalid("This project has no folder, so share text with content instead");
    const abs = safeResolve(project.root_path, input.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw notFound("File");
    if (fs.statSync(abs).size > MAX_BYTES) throw invalid("Artifacts can be at most 25 MB");
    bytes = fs.readFileSync(abs);
    sourcePath = path.relative(project.root_path, abs).replace(/\\/g, "/");
    name = path.basename(abs);
  } else {
    bytes = input.data_base64 !== undefined ? Buffer.from(input.data_base64, "base64") : Buffer.from(input.content ?? "", "utf8");
    if (!bytes.length) throw invalid("Content is empty");
    if (bytes.length > MAX_BYTES) throw invalid("Artifacts can be at most 25 MB");
    name = input.filename?.trim() || "artifact.txt";
    if (input.data_base64 !== undefined) name = name.replace(/[^\w .-]/g, "_").slice(-120);
    if (!/^[\w .-]{1,120}$/.test(name)) throw invalid("filename: letters, numbers, spaces, dots and dashes only");
  }
  const mime = mimeOf(name);
  if (isTextMime(mime)) {
    const secret = findSecret(s, bytes.subarray(0, TEXT_PREVIEW).toString("utf8"));
    if (secret) throw invalid(`Rejected: artifact looks like it contains a ${secret}`);
  }
  const note = (input.note ?? "").trim().slice(0, 5000);
  const t = now();
  const sha1 = createHash("sha1").update(bytes).digest("hex");

  let artifact: Artifact;
  if (input.artifact_id) {
    artifact = getArtifact(s, projectId, input.artifact_id);
    if (artifact.status === "archived") throw invalid("This artifact is archived");
  } else {
    if (!input.title?.trim()) throw invalid("title is required for a new artifact");
    const kind = input.kind ?? (mime.startsWith("image/") ? "image" : "document");
    if (!ARTIFACT_KINDS.includes(kind)) throw invalid("Unknown artifact kind");
    if (input.task_id) getTask(s, projectId, input.task_id);
    const id = newId("art");
    s.db.run(
      "INSERT INTO artifacts (id, project_id, title, kind, task_id, created_by, status, version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,0,?,?)",
      id, projectId, input.title.trim().slice(0, 300), kind, input.task_id ?? null, a.actor, "in_review", t, t,
    );
    artifact = getArtifact(s, projectId, id);
  }
  const version = artifact.version + 1;
  const stored = `v${version}${path.extname(name).toLowerCase().replace(/[^.\w]/g, "")}`;
  const dir = dirOf(s, projectId, artifact.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, stored), bytes);
  s.db.tx(() => {
    s.db.run(
      "INSERT INTO artifact_versions (id, artifact_id, project_id, version, source_path, stored_name, mime, size, sha1, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      newId("arv"), artifact.id, projectId, version, sourcePath, stored, mime, bytes.length, sha1, note, a.actor, t,
    );
    // A new version needs a fresh review (chat attachments don't).
    s.db.run("UPDATE artifacts SET version = ?, status = ?, updated_at = ? WHERE id = ?", version, input.attachment ? "approved" : "in_review", t, artifact.id);
  });
  s.log(a, projectId, "artifact.share", { type: "artifact", id: artifact.id }, { version, source: sourcePath, size: bytes.length });
  s.emit({ topic: "artifacts", project_id: projectId });
  const needsReview = !input.attachment && (input.needs_review ?? !EVIDENCE_KINDS.has(artifact.kind));
  s.db.run("UPDATE artifacts SET needs_review = ?, status = CASE WHEN ? = 0 THEN 'approved' ELSE status END WHERE id = ?", needsReview ? 1 : 0, needsReview ? 1 : 0, artifact.id);
  const reviewer: AgentId | null = !needsReview ? null : isAgent(a) ? other(a.actor) : input.review_by ?? null;
  if (reviewer) {
    try {
      sendMessage(
        s,
        projectId,
        {
          saved: true,
          recipient: reviewer,
          kind: "review_request",
          body: `Shared ${version === 1 ? "a new artifact" : `version ${version} of an artifact`}: **${artifact.title}** (${artifact.id}, ${mime}). ${note ? `Note: ${note}. ` : ""}Look at it with artifact_get and answer with artifact_review.`,
          metadata: { artifact_id: artifact.id, version, task_id: artifact.task_id },
        },
        a,
      );
    } catch {}
  }
  return getArtifact(s, projectId, artifact.id);
}

/** Approve, request changes on, or comment on the latest version. Agents can't approve their own. */
export function reviewArtifact(
  s: Studio,
  projectId: string,
  id: string,
  input: { verdict: ArtifactReview["verdict"]; comment?: string; version?: number },
  a: Actx = USER,
): Artifact {
  const art = getArtifact(s, projectId, id);
  if (!["approved", "changes_requested", "comment"].includes(input.verdict)) throw invalid("verdict must be approved, changes_requested or comment");
  const version = input.version ?? art.version;
  const v = versionRow(s, projectId, id, version);
  if (version !== art.version && input.verdict !== "comment") throw invalid(`Only the latest version (${art.version}) can be approved or sent back`);
  if (isAgent(a) && v.created_by === a.actor && input.verdict !== "comment") throw forbidden("You can't approve or reject your own artifact; the other agent or the user reviews it");
  const comment = (input.comment ?? "").trim().slice(0, 10_000);
  if (input.verdict === "changes_requested" && !comment) throw invalid("Say what should change (comment)");
  const t = now();
  s.db.run(
    "INSERT INTO artifact_reviews (id, artifact_id, project_id, version, reviewer, verdict, comment, created_at) VALUES (?,?,?,?,?,?,?,?)",
    newId("arr"), id, projectId, version, a.actor, input.verdict, comment, t,
  );
  if (input.verdict !== "comment") s.db.run("UPDATE artifacts SET status = ?, updated_at = ? WHERE id = ?", input.verdict as ArtifactStatus, t, id);
  // Approving it finishes the reviewer's review tasks for this artifact (or for the task that made it).
  if (input.verdict === "approved" && isAgent(a)) completeReviewTasks(s, projectId, [id, art.task_id ?? ""], a.actor);
  s.log(a, projectId, "artifact.review", { type: "artifact", id }, { version, verdict: input.verdict });
  s.emit({ topic: "artifacts", project_id: projectId });
  const author = v.created_by as string;
  if (author !== a.actor && (author === "user" || (AGENT_IDS as readonly string[]).includes(author))) {
    try {
      sendMessage(
        s,
        projectId,
        {
          saved: true,
          recipient: author as AgentId | "user",
          kind: "review_result",
          body: `${input.verdict === "approved" ? "Approved" : input.verdict === "changes_requested" ? "Changes requested on" : "Comment on"} artifact **${art.title}** v${version} (${id}).${comment ? `\n\n${comment}` : ""}`,
          metadata: { artifact_id: id, version, verdict: input.verdict, no_wake: input.verdict === "comment" && author === "user" },
        },
        a,
      );
    } catch {}
  }
  return getArtifact(s, projectId, id);
}

export function archiveArtifact(s: Studio, projectId: string, id: string, a: Actx = USER) {
  getArtifact(s, projectId, id);
  s.db.run("UPDATE artifacts SET status = 'archived', updated_at = ? WHERE id = ?", now(), id);
  s.log(a, projectId, "artifact.archive", { type: "artifact", id });
  s.emit({ topic: "artifacts", project_id: projectId });
  return { ok: true };
}

/** Permanent delete (user only): removes the stored copies too. */
export function deleteArtifact(s: Studio, projectId: string, id: string, a: Actx = USER) {
  if (isAgent(a)) throw forbidden("Agents can't delete artifacts");
  const art = getArtifact(s, projectId, id);
  s.db.run("DELETE FROM artifacts WHERE id = ? AND project_id = ?", id, projectId);
  fs.rmSync(dirOf(s, projectId, id), { recursive: true, force: true });
  s.log(a, projectId, "artifact.delete", { type: "artifact", id }, { title: art.title });
  s.emit({ topic: "artifacts", project_id: projectId });
  return { ok: true };
}

/** One version's content for viewing: text inline; images as a data URL (for the UI); other binaries described only. */
export function artifactContent(s: Studio, projectId: string, id: string, version?: number, opts: { dataUrl?: boolean } = {}) {
  const { row, file, bytes } = versionBytes(s, projectId, id, version);
  const text = isTextMime(row.mime);
  return {
    title: s.db.get<{ title: string }>("SELECT title FROM artifacts WHERE id = ? AND project_id = ?", id, projectId)?.title ?? "",
    version: row.version,
    mime: row.mime,
    size: row.size,
    text: text ? bytes.subarray(0, TEXT_PREVIEW).toString("utf8") : null,
    truncated: text && bytes.length > TEXT_PREVIEW,
    data_url: opts.dataUrl && row.mime.startsWith("image/") && row.mime !== "image/svg+xml" && bytes.length <= 10 * 1024 * 1024 ? `data:${row.mime};base64,${bytes.toString("base64")}` : null,
    stored_path: file,
    // The best file for an agent to open: the copy in the project folder (agents can usually read
    // inside the project, while Brimtail's own folder may be blocked), but only if it still has this
    // version's exact content.
    open_path: projectCopy(s, projectId, row) ?? file,
  };
}

function projectCopy(s: Studio, projectId: string, row: any): string | null {
  const root = getProject(s, projectId).root_path;
  if (!root || !row.source_path) return null;
  try {
    const abs = safeResolve(root, row.source_path);
    if (!fs.existsSync(abs) || fs.statSync(abs).size !== row.size) return null;
    return createHash("sha1").update(fs.readFileSync(abs)).digest("hex") === row.sha1 ? abs : null;
  } catch {
    return null;
  }
}

/** Compares two versions: a line diff for text, a size/hash comparison otherwise. */
export function compareVersions(s: Studio, projectId: string, id: string, from: number, to: number) {
  const A = versionBytes(s, projectId, id, from);
  const B = versionBytes(s, projectId, id, to);
  const same = A.row.sha1 === B.row.sha1;
  if (isTextMime(A.row.mime) && isTextMime(B.row.mime)) {
    const d = diffLines(A.bytes.subarray(0, TEXT_PREVIEW).toString("utf8"), B.bytes.subarray(0, TEXT_PREVIEW).toString("utf8"));
    return { same, text: true, added: d.added, removed: d.removed, coarse: d.coarse, lines: compactDiff(d) };
  }
  return { same, text: false, from_size: A.row.size, to_size: B.row.size };
}
