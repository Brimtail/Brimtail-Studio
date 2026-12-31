import { now } from "../db.js";
import type { Studio } from "../studio.js";

export function reviewSettled(s: Studio, project: string, task: string) {
  const row = s.db.get<{ status: string; verdict: string | null }>(
    `SELECT status, (SELECT json_extract(details, '$.verdict') FROM task_events
      WHERE task_id = tasks.id AND kind = 'review' ORDER BY rowid DESC LIMIT 1) AS verdict
     FROM tasks WHERE project_id = ? AND id = ?`, project, task);
  return !row || ["completed", "cancelled"].includes(row.status) || row.verdict === "approved";
}

// Studio coalesces unread notifications by project, category and title.
export function clearReviewAlert(s: Studio, project: string, title: string) {
  if (s.db.get("SELECT 1 FROM decisions WHERE project_id = ? AND title = ? AND status = 'open'", project, title)) return;
  s.db.run("UPDATE notifications SET read = 1 WHERE project_id = ? AND category = 'approval_required' AND title = ? AND read = 0",
    project, `Decision needed: ${title}`);
  s.emit({ topic: "notifications", project_id: project });
}

/** Without a task, sweep old questions once when Studio opens its database. */
export function closeReviewQuestions(s: Studio, task?: string) {
  const query = "SELECT id, project_id, ref_id, title FROM decisions WHERE kind = 'review_deadlock' AND ref_type = 'task' AND status = 'open'";
  const rows = s.db.all<{ id: string; project_id: string; ref_id: string; title: string }>(
    task ? query + " AND ref_id = ?" : query, ...(task ? [task] : []));
  for (const d of rows) {
    if (!task && !reviewSettled(s, d.project_id, d.ref_id)) continue;
    s.db.run("UPDATE decisions SET status = 'cancelled', answered_at = ? WHERE id = ?", now(), d.id);
    clearReviewAlert(s, d.project_id, d.title);
    s.emit({ topic: "team", project_id: d.project_id });
  }
}
