// Database migrations. Each entry runs once, in order, inside a transaction.
// Never edit a migration that has shipped; add a new one instead.

export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: "init",
    sql: /* sql */ `
CREATE TABLE projects (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  root_path     TEXT,
  requirements  TEXT NOT NULL DEFAULT '',
  progress      TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  settings      TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE agents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  provider    TEXT NOT NULL,
  color       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE sessions (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id              TEXT NOT NULL REFERENCES agents(id),
  label                 TEXT NOT NULL DEFAULT '',
  workspace             TEXT,
  token_hash            TEXT NOT NULL UNIQUE,
  status                TEXT NOT NULL CHECK (status IN ('authorized','revoked')),
  activity_status       TEXT NOT NULL DEFAULT 'offline',
  current_activity      TEXT,
  current_task_id       TEXT,
  files_in_progress     TEXT NOT NULL DEFAULT '[]',
  provider_session_ref  TEXT,
  authorized_at         TEXT NOT NULL,
  connected_at          TEXT,
  last_activity_at      TEXT,
  revoked_at            TEXT
);
CREATE INDEX idx_sessions_project ON sessions(project_id);

CREATE TABLE session_permissions (
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  permission  TEXT NOT NULL,
  PRIMARY KEY (session_id, permission)
);

CREATE TABLE memories (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  source_agent       TEXT NOT NULL,
  title              TEXT NOT NULL,
  content            TEXT NOT NULL,
  category           TEXT NOT NULL,
  tags               TEXT NOT NULL DEFAULT '[]',
  verification       TEXT NOT NULL DEFAULT 'unverified'
                     CHECK (verification IN ('confirmed','unverified','assumption','outdated','conflicting')),
  review_status      TEXT NOT NULL DEFAULT 'approved'
                     CHECK (review_status IN ('pending_review','approved','rejected')),
  pinned             INTEGER NOT NULL DEFAULT 0,
  archived           INTEGER NOT NULL DEFAULT 0,
  revision           INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX idx_memories_project ON memories(project_id);

CREATE VIRTUAL TABLE memories_fts USING fts5(
  title, content, tags, content='memories', content_rowid='rowid', tokenize='porter unicode61'
);
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, content, tags) VALUES (new.rowid, new.title, new.content, new.tags);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, content, tags) VALUES ('delete', old.rowid, old.title, old.content, old.tags);
END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, content, tags) VALUES ('delete', old.rowid, old.title, old.content, old.tags);
  INSERT INTO memories_fts(rowid, title, content, tags) VALUES (new.rowid, new.title, new.content, new.tags);
END;

CREATE TABLE memory_revisions (
  id                     TEXT PRIMARY KEY,
  memory_id              TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  project_id             TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  revision               INTEGER NOT NULL,
  title                  TEXT NOT NULL,
  content                TEXT NOT NULL,
  category               TEXT NOT NULL,
  tags                   TEXT NOT NULL,
  verification           TEXT NOT NULL,
  changed_by             TEXT NOT NULL,
  changed_by_session_id  TEXT,
  created_at             TEXT NOT NULL
);
CREATE INDEX idx_memrev_memory ON memory_revisions(memory_id);

CREATE TABLE memory_relations (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_id     TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  to_id       TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  relation    TEXT NOT NULL DEFAULT 'related',
  created_at  TEXT NOT NULL,
  UNIQUE (from_id, to_id, relation)
);
-- Isolation enforced by the database itself: a relation can never cross projects.
CREATE TRIGGER memory_relations_same_project BEFORE INSERT ON memory_relations
WHEN (SELECT project_id FROM memories WHERE id = NEW.from_id) IS NOT NEW.project_id
  OR (SELECT project_id FROM memories WHERE id = NEW.to_id) IS NOT NEW.project_id
BEGIN SELECT RAISE(ABORT, 'cross-project memory relation rejected'); END;

CREATE TABLE tasks (
  id                   TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title                TEXT NOT NULL,
  description          TEXT NOT NULL DEFAULT '',
  priority             TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','critical')),
  status               TEXT NOT NULL DEFAULT 'backlog'
                       CHECK (status IN ('backlog','planned','assigned','in_progress','blocked','under_review','testing','completed','failed','cancelled')),
  assigned_agent       TEXT REFERENCES agents(id),
  owner_session_id     TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  acceptance_criteria  TEXT NOT NULL DEFAULT '[]',
  progress             TEXT NOT NULL DEFAULT '',
  progress_pct         INTEGER NOT NULL DEFAULT 0,
  related_files        TEXT NOT NULL DEFAULT '[]',
  related_memories     TEXT NOT NULL DEFAULT '[]',
  milestone            TEXT,
  start_date           TEXT,
  target_date          TEXT,
  completion_override  INTEGER NOT NULL DEFAULT 0,
  created_by           TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  completed_at         TEXT
);
CREATE INDEX idx_tasks_project ON tasks(project_id);

CREATE TABLE task_dependencies (
  task_id        TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id  TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);
CREATE TRIGGER task_dependencies_same_project BEFORE INSERT ON task_dependencies
WHEN (SELECT project_id FROM tasks WHERE id = NEW.task_id) IS NOT (SELECT project_id FROM tasks WHERE id = NEW.depends_on_id)
BEGIN SELECT RAISE(ABORT, 'cross-project task dependency rejected'); END;

CREATE TABLE task_events (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  session_id  TEXT,
  details     TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_task_events_task ON task_events(task_id);

CREATE TABLE conversations (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'group' CHECK (kind IN ('direct','group','review','handoff')),
  max_turns   INTEGER NOT NULL DEFAULT 20,
  turn_count  INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','limit_reached')),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE messages (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender             TEXT NOT NULL,
  sender_session_id  TEXT,
  recipient          TEXT,
  kind               TEXT NOT NULL DEFAULT 'message',
  body               TEXT NOT NULL,
  metadata           TEXT NOT NULL DEFAULT '{}',
  created_at         TEXT NOT NULL
);
CREATE INDEX idx_messages_project ON messages(project_id, created_at);
CREATE TRIGGER messages_same_project BEFORE INSERT ON messages
WHEN (SELECT project_id FROM conversations WHERE id = NEW.conversation_id) IS NOT NEW.project_id
BEGIN SELECT RAISE(ABORT, 'cross-project message rejected'); END;

CREATE TABLE message_reads (
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  reader      TEXT NOT NULL,
  read_at     TEXT NOT NULL,
  PRIMARY KEY (message_id, reader)
);

CREATE TABLE checkpoints (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id     TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  session_id  TEXT,
  agent       TEXT NOT NULL,
  summary     TEXT NOT NULL,
  git_ref     TEXT,
  state       TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL
);

CREATE TABLE handoffs (
  id                      TEXT PRIMARY KEY,
  project_id              TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id                 TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  from_agent              TEXT NOT NULL REFERENCES agents(id),
  from_session_id         TEXT,
  to_agent                TEXT NOT NULL REFERENCES agents(id),
  status                  TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','cancelled')),
  reason                  TEXT NOT NULL DEFAULT '',
  package                 TEXT NOT NULL,
  checkpoint_id           TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
  review_notes            TEXT,
  accepted_by_session_id  TEXT,
  created_at              TEXT NOT NULL,
  accepted_at             TEXT
);

CREATE TABLE usage_snapshots (
  id                 TEXT PRIMARY KEY,
  agent_id           TEXT NOT NULL REFERENCES agents(id),
  source             TEXT NOT NULL CHECK (source IN ('agent_report','limit_error','manual','adapter')),
  percent_remaining  REAL CHECK (percent_remaining IS NULL OR (percent_remaining >= 0 AND percent_remaining <= 100)),
  remaining_text     TEXT,
  reset_at           TEXT,
  limit_reached      INTEGER NOT NULL DEFAULT 0,
  note               TEXT,
  session_id         TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX idx_usage_agent ON usage_snapshots(agent_id, created_at);

CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,
  category    TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  level       TEXT NOT NULL DEFAULT 'info',
  read        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE TABLE activity_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   TEXT,
  actor        TEXT NOT NULL,
  session_id   TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  details      TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_activity_project ON activity_logs(project_id, id);

CREATE TABLE file_locks (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  session_id  TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  exclusive   INTEGER NOT NULL DEFAULT 1,
  reason      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  expires_at  TEXT,
  UNIQUE (project_id, path)
);

CREATE TABLE integrations (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  enabled        INTEGER NOT NULL DEFAULT 0,
  permissions    TEXT NOT NULL DEFAULT '[]',
  allowed_paths  TEXT NOT NULL DEFAULT '[]',
  config         TEXT NOT NULL DEFAULT '{}',
  updated_at     TEXT NOT NULL
);

CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- Only user-chosen node positions are stored. Nodes and edges themselves are
-- always derived from the real tables above, so the graph cannot drift.
CREATE TABLE graph_layout (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL,
  x           REAL NOT NULL,
  y           REAL NOT NULL,
  pinned      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project_id, node_id)
);
`,
  },
  {
    version: 2,
    name: "graph_hidden",
    sql: /* sql */ `
-- Nodes the user chose to hide from the graph. The underlying data is untouched.
CREATE TABLE graph_hidden (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL,
  hidden_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, node_id)
);
`,
  },
  {
    version: 3,
    name: "usage_weekly_window",
    sql: /* sql */ `
-- Subscriptions have two limits: a short (5-hour) window and a weekly one.
-- percent_remaining / reset_at = the 5-hour window; these = the weekly window.
ALTER TABLE usage_snapshots ADD COLUMN weekly_percent_remaining REAL;
ALTER TABLE usage_snapshots ADD COLUMN weekly_reset_at TEXT;
`,
  },
  {
    version: 4,
    name: "file_lock_display_path",
    sql: /* sql */ `
-- path stays lower-case for matching (Windows paths ignore capitals); this keeps the
-- spelling the agent used, for display.
ALTER TABLE file_locks ADD COLUMN display_path TEXT;
`,
  },
  {
    version: 5,
    name: "managed_mode",
    sql: /* sql */ `
-- Managed mode: Brimtail Studio starts an agent's CLI itself when something arrives for it.
ALTER TABLE sessions ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
-- The CLI's own conversation id (Claude session id / Codex thread id), so each run continues it.
ALTER TABLE sessions ADD COLUMN cli_session TEXT;

CREATE TABLE managed_runs (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent         TEXT NOT NULL,
  session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','stopped','timed_out','limit_reached')),
  cli_session   TEXT,
  result        TEXT,
  error         TEXT,
  output_tail   TEXT,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  started_at    TEXT NOT NULL,
  finished_at   TEXT
);
CREATE INDEX idx_managed_runs_project ON managed_runs(project_id, started_at);
`,
  },
  {
    version: 6,
    name: "handoff_owner",
    sql: /* sql */ `
-- The agent that started a task before handing it over; it reviews the finished result.
ALTER TABLE tasks ADD COLUMN handed_off_from TEXT;
`,
  },
  {
    version: 7,
    name: "team_collaboration",
    sql: /* sql */ `
-- What each agent says it can do in this project (self-reported; refreshed at kickoff).
CREATE TABLE agent_capabilities (
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  session_id   TEXT,
  tools        TEXT NOT NULL DEFAULT '[]',
  strengths    TEXT NOT NULL DEFAULT '[]',
  limitations  TEXT NOT NULL DEFAULT '[]',
  notes        TEXT NOT NULL DEFAULT '',
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, agent_id)
);

-- Plans the agents propose to each other; tasks are created only once both agree.
CREATE TABLE plans (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title             TEXT NOT NULL,
  objective         TEXT NOT NULL DEFAULT '',
  approach          TEXT NOT NULL DEFAULT '',
  roles             TEXT NOT NULL DEFAULT '{}',
  tasks             TEXT NOT NULL DEFAULT '[]',
  status            TEXT NOT NULL CHECK (status IN ('proposed','changes_requested','agreed','rejected','superseded','needs_user')),
  proposed_by       TEXT NOT NULL,
  round             INTEGER NOT NULL DEFAULT 1,
  supersedes        TEXT REFERENCES plans(id) ON DELETE SET NULL,
  responses         TEXT NOT NULL DEFAULT '[]',
  created_task_ids  TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX idx_plans_project ON plans(project_id, created_at);

-- Structured review findings: each must be answered by the task's author.
CREATE TABLE review_findings (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  reviewer      TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('blocking','major','minor','nit')),
  title         TEXT NOT NULL,
  details       TEXT NOT NULL DEFAULT '',
  file          TEXT,
  line          INTEGER,
  proposed_fix  TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixed','disputed','resolved')),
  response      TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_findings_task ON review_findings(task_id);

-- Questions for the user: disagreements, missing requirements, risky actions, plan approvals.
CREATE TABLE decisions (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('disagreement','missing_requirement','risky_action','plan_approval','review_deadlock','other')),
  title         TEXT NOT NULL,
  question      TEXT NOT NULL,
  context       TEXT NOT NULL DEFAULT '',
  options       TEXT NOT NULL DEFAULT '[]',
  raised_by     TEXT NOT NULL,
  ref_type      TEXT,
  ref_id        TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','cancelled')),
  answer        TEXT,
  answer_notes  TEXT,
  created_at    TEXT NOT NULL,
  answered_at   TEXT
);
CREATE INDEX idx_decisions_project ON decisions(project_id, status);

-- The kind of work a task is, so results can be tracked per skill.
ALTER TABLE tasks ADD COLUMN skill_area TEXT;
`,
  },
  {
    version: 8,
    name: "monitor_and_handoff_validation",
    sql: /* sql */ `
-- Blocker messages from before this time no longer show in the Agent Monitor (the user cleared them).
ALTER TABLE sessions ADD COLUMN blockers_cleared_at TEXT;
-- What the receiving agent checked before accepting a handoff (JSON), and when it resumed the work.
ALTER TABLE handoffs ADD COLUMN validation TEXT;
ALTER TABLE handoffs ADD COLUMN resumed_at TEXT;
`,
  },
  {
    version: 9,
    name: "artifacts_snapshots_health_jobs",
    sql: /* sql */ `
-- Shared artifacts: each version's file is copied into the data folder, so old versions stay comparable.
CREATE TABLE artifacts (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  kind        TEXT NOT NULL,
  task_id     TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_by  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'in_review' CHECK (status IN ('in_review','approved','changes_requested','archived')),
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_artifacts_project ON artifacts(project_id, updated_at);
CREATE TABLE artifact_versions (
  id           TEXT PRIMARY KEY,
  artifact_id  TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  source_path  TEXT,
  stored_name  TEXT NOT NULL,
  mime         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  sha1         TEXT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  UNIQUE (artifact_id, version)
);
CREATE TABLE artifact_reviews (
  id           TEXT PRIMARY KEY,
  artifact_id  TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  reviewer     TEXT NOT NULL,
  verdict      TEXT NOT NULL CHECK (verdict IN ('approved','changes_requested','comment')),
  comment      TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

-- Time Machine: file snapshots (content-addressed copies in the data folder) plus task/memory state.
CREATE TABLE snapshots (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  label          TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('manual','auto','checkpoint','before_restore','scheduled')),
  created_by     TEXT NOT NULL,
  checkpoint_id  TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
  file_count     INTEGER NOT NULL DEFAULT 0,
  total_size     INTEGER NOT NULL DEFAULT 0,
  skipped        INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL
);
CREATE INDEX idx_snapshots_project ON snapshots(project_id, created_at);

-- Project Health: results of test and dependency-audit runs.
CREATE TABLE health_runs (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('tests','audit')),
  command      TEXT NOT NULL,
  ok           INTEGER NOT NULL,
  summary      TEXT NOT NULL DEFAULT '{}',
  output_tail  TEXT NOT NULL DEFAULT '',
  duration_ms  INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX idx_health_project ON health_runs(project_id, kind, created_at);

-- Scheduled jobs.
CREATE TABLE scheduled_jobs (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('snapshot','tests','audit','backup','agent_prompt')),
  every_minutes  INTEGER,
  at_time        TEXT,
  weekdays       TEXT NOT NULL DEFAULT '[]',
  agent          TEXT,
  prompt         TEXT NOT NULL DEFAULT '',
  enabled        INTEGER NOT NULL DEFAULT 1,
  last_run_at    TEXT,
  next_run_at    TEXT,
  last_status    TEXT,
  last_output    TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
`,
  },
  {
    version: 10,
    name: "message_threads",
    sql: /* sql */ `
-- Chat threads: a reply points at the first message of its thread.
ALTER TABLE messages ADD COLUMN reply_to TEXT;
CREATE INDEX idx_messages_reply ON messages(reply_to);
`,
  },
  {
    version: 11,
    name: "lean_context_models_playbooks",
    sql: /* sql */ `
-- When this session last loaded the project context (project_get_updates returns only what changed since).
ALTER TABLE sessions ADD COLUMN context_read_at TEXT;
-- The model and effort Brimtail asked for, and what the CLI itself reported using.
ALTER TABLE managed_runs ADD COLUMN model_requested TEXT;
ALTER TABLE managed_runs ADD COLUMN effort_requested TEXT;
ALTER TABLE managed_runs ADD COLUMN model_reported TEXT;
ALTER TABLE managed_runs ADD COLUMN effort_reported TEXT;

-- What Brimtail found installed for each agent on this PC (tools, plugins, skills, MCP servers): names only.
CREATE TABLE agent_detected (
  agent_id     TEXT PRIMARY KEY REFERENCES agents(id),
  tools        TEXT NOT NULL DEFAULT '[]',
  plugins      TEXT NOT NULL DEFAULT '[]',
  skills       TEXT NOT NULL DEFAULT '[]',
  mcp_servers  TEXT NOT NULL DEFAULT '[]',
  source       TEXT NOT NULL DEFAULT '',
  detected_at  TEXT NOT NULL
);

-- Playbooks: reusable templates the agents write for a kind of objective (steps, who did what best,
-- tools that worked). Project ones stay in the project; ones you publish go to the shared library.
CREATE TABLE playbooks (
  id           TEXT PRIMARY KEY,
  project_id   TEXT REFERENCES projects(id) ON DELETE SET NULL,
  scope        TEXT NOT NULL DEFAULT 'project' CHECK (scope IN ('project','library')),
  title        TEXT NOT NULL,
  applies_to   TEXT NOT NULL DEFAULT '',
  summary      TEXT NOT NULL DEFAULT '',
  steps        TEXT NOT NULL DEFAULT '[]',
  roles        TEXT NOT NULL DEFAULT '{}',
  tools        TEXT NOT NULL DEFAULT '[]',
  lessons      TEXT NOT NULL DEFAULT '[]',
  created_by   TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  uses         INTEGER NOT NULL DEFAULT 0,
  source_project_name TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX idx_playbooks_scope ON playbooks(scope, project_id);
`,
  },
  {
    version: 12,
    name: "review_tasks_and_evidence",
    sql: /* sql */ `
-- A review task's only job is reviewing another task (or the artifact it produced). It completes
-- by itself once the reviewer and the author agree, with no claiming, self-rating or second review.
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';
ALTER TABLE tasks ADD COLUMN review_of TEXT;
-- Evidence (screenshots, logs, test output) shared for information only: no review request.
ALTER TABLE artifacts ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 1;
-- Screenshots, logs, diffs and test results that nobody ever reviewed were evidence: stop waiting on them.
UPDATE artifacts SET needs_review = 0, status = 'approved'
 WHERE kind IN ('screenshot','log','diff','test_result') AND status = 'in_review'
   AND NOT EXISTS (SELECT 1 FROM artifact_reviews r WHERE r.artifact_id = artifacts.id);
`,
  },
  {
    version: 13,
    name: "memory_embeddings",
    sql: /* sql */ `
-- Semantic search: a "meaning fingerprint" per memory from the local model. hash = what it was made
-- from, so only new or changed memories are redone. Deleted with the memory.
CREATE TABLE memory_embeddings (
  memory_id   TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  hash        TEXT NOT NULL,
  vec         BLOB NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_memory_embeddings_project ON memory_embeddings(project_id, model);
`,
  },
  {
    version: 14,
    name: "plan_template_and_user_input",
    sql: /* sql */ `
-- Two new kinds of decision for you: a step neither agent could do (needs_input) and generated
-- concept images to approve (concept_approval). Decisions can carry attachments (artifact ids).
CREATE TABLE decisions_v14 (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('disagreement','missing_requirement','risky_action','plan_approval','review_deadlock','needs_input','concept_approval','other')),
  title         TEXT NOT NULL,
  question      TEXT NOT NULL,
  context       TEXT NOT NULL DEFAULT '',
  options       TEXT NOT NULL DEFAULT '[]',
  raised_by     TEXT NOT NULL,
  ref_type      TEXT,
  ref_id        TEXT,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','cancelled')),
  answer        TEXT,
  answer_notes  TEXT,
  created_at    TEXT NOT NULL,
  answered_at   TEXT,
  attachments   TEXT NOT NULL DEFAULT '[]'
);
INSERT INTO decisions_v14 (id, project_id, kind, title, question, context, options, raised_by, ref_type, ref_id, status, answer, answer_notes, created_at, answered_at)
  SELECT id, project_id, kind, title, question, context, options, raised_by, ref_type, ref_id, status, answer, answer_notes, created_at, answered_at FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v14 RENAME TO decisions;
CREATE INDEX idx_decisions_project ON decisions(project_id, status);
-- Plans: milestones with their "done when" gates, and Brimtail's check of the plan (who's better placed, gaps).
ALTER TABLE plans ADD COLUMN milestones TEXT NOT NULL DEFAULT '[]';
ALTER TABLE plans ADD COLUMN checks TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    version: 15,
    name: "vault_foundations",
    sql: /* sql */ `
-- Where a memory came from (the chat it was made in), files and images attached to it, your own
-- labelled fields, a place in nested groups (path like "Game/Weapons/Sword"), and locked notes
-- (content encrypted with a password only you know; agents see that it exists, never its text).
ALTER TABLE memories ADD COLUMN conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
ALTER TABLE memories ADD COLUMN properties TEXT NOT NULL DEFAULT '{}';
ALTER TABLE memories ADD COLUMN path TEXT NOT NULL DEFAULT '';
ALTER TABLE memories ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_memories_conversation ON memories(conversation_id);
CREATE INDEX idx_memories_path ON memories(project_id, path);
`,
  },
  {
    version: 16,
    name: "learning_loop",
    sql: /* sql */ `
-- Which lessons and examples were handed to which agent for which task, and whether the agent
-- said they helped (useful: NULL = no answer, 0 = not useful, 1 = useful).
CREATE TABLE lesson_serves (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  memory_id   TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  served_at   TEXT NOT NULL,
  useful      INTEGER,
  PRIMARY KEY (task_id, memory_id)
);
CREATE INDEX idx_lesson_serves_memory ON lesson_serves(memory_id);
-- A review finding that repeats a mistake already in the skill journal points at that lesson.
ALTER TABLE review_findings ADD COLUMN repeat_of TEXT;
`,
  },
  {
    version: 17,
    name: "vault_tools",
    sql: /* sql */ `
-- Smart lists: saved memory filters ("unverified decisions from Codex this week").
CREATE TABLE saved_queries (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  query       TEXT NOT NULL DEFAULT '{}',
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_saved_queries_project ON saved_queries(project_id);
-- Canvas boards: cards (memories, notes, images) placed freely and linked with arrows.
CREATE TABLE canvases (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  data        TEXT NOT NULL DEFAULT '{"cards":[],"links":[]}',
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX idx_canvases_project ON canvases(project_id);
-- Optional copy of the vault as Markdown files in a folder you choose (opens in Obsidian).
-- manifest = memory id -> file written, so Brimtail only ever removes files it wrote itself.
CREATE TABLE vault_sync (
  project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  dir         TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 0,
  manifest    TEXT NOT NULL DEFAULT '{}',
  last_sync   TEXT,
  last_error  TEXT
);
`,
  },
  {
    version: 18,
    name: "shared_library",
    sql: /* sql */ `
-- One library shared by all projects: memories, lessons and examples you approved, copied in with
-- where they came from. Projects read it only if you allow it (library_access), and get copies.
CREATE TABLE library_items (
  id                   TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('memory','lesson','example')),
  title                TEXT NOT NULL,
  content              TEXT NOT NULL,
  category             TEXT NOT NULL,
  tags                 TEXT NOT NULL DEFAULT '[]',
  properties           TEXT NOT NULL DEFAULT '{}',
  path                 TEXT NOT NULL DEFAULT '',
  skill                TEXT,
  source_project_id    TEXT,
  source_project_name  TEXT NOT NULL DEFAULT '',
  source_memory_id     TEXT,
  contributed_by       TEXT NOT NULL,
  approved_by          TEXT NOT NULL DEFAULT 'user',
  uses                 INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE INDEX idx_library_kind ON library_items(kind, skill);
CREATE UNIQUE INDEX idx_library_source ON library_items(source_memory_id) WHERE source_memory_id IS NOT NULL;
-- The library's own graph: links between items (carried over from the projects they came from).
CREATE TABLE library_links (
  from_id   TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  to_id     TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  relation  TEXT NOT NULL DEFAULT 'related',
  PRIMARY KEY (from_id, to_id, relation)
);
-- Per project: off (default), read, or read + contribute (contributions wait for your approval).
CREATE TABLE library_access (
  project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  level       TEXT NOT NULL DEFAULT 'off' CHECK (level IN ('off','read','contribute'))
);
-- What an agent offered to the library, waiting for you.
CREATE TABLE library_proposals (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  memory_id   TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  proposed_by TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at  TEXT NOT NULL,
  decided_at  TEXT,
  item_id     TEXT
);
CREATE INDEX idx_library_proposals_status ON library_proposals(status);
-- Which project copied which item (copies, not live links).
CREATE TABLE library_copies (
  item_id     TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  memory_id   TEXT NOT NULL,
  copied_by   TEXT NOT NULL,
  copied_at   TEXT NOT NULL,
  PRIMARY KEY (item_id, project_id)
);
`,
  },
  {
    version: 19,
    name: "bridges",
    sql: /* sql */ `
-- Blender and Roblox Studio, run by Brimtail and offered to the agents with your rules.
CREATE TABLE bridges (
  name        TEXT PRIMARY KEY CHECK (name IN ('blender','roblox')),
  enabled     INTEGER NOT NULL DEFAULT 0,
  command     TEXT NOT NULL,
  args        TEXT NOT NULL DEFAULT '[]',
  updated_at  TEXT NOT NULL
);
-- Which projects' agents get which bridge (off unless you turn it on for the project).
CREATE TABLE bridge_projects (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  bridge      TEXT NOT NULL,
  rojo_dir    TEXT,
  PRIMARY KEY (project_id, bridge)
);
-- Areas an agent is changing (a game-tree branch, a Blender object or collection).
CREATE TABLE bridge_locks (
  bridge      TEXT NOT NULL,
  area        TEXT NOT NULL,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  PRIMARY KEY (bridge, area)
);
-- Outside assets inserted into a game: each must have its scripts checked before the game is saved.
CREATE TABLE bridge_assets (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  bridge       TEXT NOT NULL,
  asset_id     TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  parent_path  TEXT NOT NULL DEFAULT '',
  inserted_by  TEXT NOT NULL,
  inserted_at  TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'needs_check' CHECK (status IN ('needs_check','checked')),
  report_artifact_id TEXT,
  checked_at   TEXT
);
CREATE INDEX idx_bridge_assets_project ON bridge_assets(project_id, status);
`,
  },
  {
    version: 20,
    name: "rule_sets",
    sql: /* sql */ `
-- Rule sets: how the agents work (Base, shared by all) plus sets per kind of project that build on it.
CREATE TABLE rule_sets (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  parent_id   TEXT,
  sections    TEXT NOT NULL DEFAULT '[]',
  builtin     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
-- Which set a project uses (none = Base).
ALTER TABLE projects ADD COLUMN rule_set_id TEXT;
`,
  },
  {
    version: 21,
    name: "rule_set_upgrades",
    sql: /* sql */ `
-- Built-in rule sections added after a set was first made, applied once each.
CREATE TABLE rule_set_upgrades (
  id          TEXT PRIMARY KEY,
  applied_at  TEXT NOT NULL
);
`,
  },
  {
    version: 22,
    name: "strikes_fresh_starts",
    sql: /* sql */ `
-- Rule strikes, per project and agent: each missed rule Brimtail can see is logged; at 3 the agent
-- saves, writes a summary and re-reads the rules before carrying on.
CREATE TABLE rule_strikes (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  rule        TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_rule_strikes ON rule_strikes(project_id, agent, created_at);
CREATE TABLE agent_strikes (
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent             TEXT NOT NULL,
  count             INTEGER NOT NULL DEFAULT 0,
  needs_checkpoint  INTEGER NOT NULL DEFAULT 0,
  needs_rules       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, agent)
);
-- Auto fresh starts: how long the agent's current CLI conversation has run.
ALTER TABLE sessions ADD COLUMN cli_runs INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN cli_tokens INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 23,
    name: "skill_library",
    sql: /* sql */ `
-- The skill library: skills are added to Brimtail (not installed into Claude/Codex, which would load
-- every one into every session). Brimtail checks each once and turns on per project only what fits.
CREATE TABLE skills (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  agents      TEXT NOT NULL DEFAULT 'both' CHECK (agents IN ('claude','codex','both')),
  source      TEXT NOT NULL DEFAULT '',
  folder      TEXT NOT NULL,
  files       INTEGER NOT NULL DEFAULT 0,
  size        INTEGER NOT NULL DEFAULT 0,
  risks       TEXT NOT NULL DEFAULT '[]',
  added_at    TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (name, source)
);
CREATE TABLE project_skills (
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  skill_id    TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, skill_id)
);
`,
  },
  {
    version: 24,
    name: "real_usage_agent_skills",
    sql: /* sql */ `
-- A run's tokens, split: re-read from the cache (cheap) or new; and how big the conversation is.
ALTER TABLE managed_runs ADD COLUMN tokens_cached INTEGER;
ALTER TABLE managed_runs ADD COLUMN context_tokens INTEGER;
-- Earlier values were a run's total, not the conversation's size: measured again on the next run.
UPDATE sessions SET cli_tokens = 0;
-- Agents turn skills on themselves: who did, why, and what they said about it afterwards.
ALTER TABLE project_skills ADD COLUMN added_by TEXT NOT NULL DEFAULT 'user';
ALTER TABLE project_skills ADD COLUMN why TEXT NOT NULL DEFAULT '';
ALTER TABLE project_skills ADD COLUMN added_at TEXT;
-- Safety: the websites a skill mentions, your OK for a flagged one, and which check it had.
ALTER TABLE skills ADD COLUMN sites TEXT NOT NULL DEFAULT '[]';
ALTER TABLE skills ADD COLUMN reviewed_at TEXT;
ALTER TABLE skills ADD COLUMN scan_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skills ADD COLUMN hash TEXT NOT NULL DEFAULT '';
ALTER TABLE skills ADD COLUMN report TEXT;
-- Skills you already turned on yourself count as looked at.
UPDATE skills SET reviewed_at = updated_at WHERE id IN (SELECT skill_id FROM project_skills);
CREATE TABLE skill_feedback (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  skill_id    TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  task_id     TEXT,
  agent       TEXT NOT NULL,
  helped      INTEGER NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_skill_feedback ON skill_feedback(skill_id);
`,
  },
  {
    version: 25,
    name: "plan_wrap_up",
    sql: /* sql */ `
-- Enforced duties per plan: NULL = not tracked (plans from before this), open, asked, done.
ALTER TABLE plans ADD COLUMN wrap_up TEXT;
`,
  },
  {
    version: 26,
    name: "unverified_findings",
    sql: /* sql */ `
-- 1 = the reviewer couldn't check something; not a fault in the work, so it doesn't count against anyone.
ALTER TABLE review_findings ADD COLUMN unverified INTEGER NOT NULL DEFAULT 0;
UPDATE review_findings SET unverified = 1 WHERE title LIKE '%evidence missing%' OR title LIKE '%could not verify%' OR title LIKE '%unable to verify%';
UPDATE memories SET archived = 1 WHERE category = 'lesson' AND id IN (SELECT repeat_of FROM review_findings WHERE unverified = 1 AND repeat_of IS NOT NULL);
UPDATE review_findings SET repeat_of = NULL WHERE unverified = 1;
`,
  },
  {
    version: 27,
    name: "chat_imports",
    sql: `
CREATE TABLE chat_imports (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  source_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  title TEXT NOT NULL,
  manifest TEXT NOT NULL,
  selected TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'paused'
);
CREATE TABLE chat_import_events (
  import_id TEXT NOT NULL REFERENCES chat_imports(id) ON DELETE CASCADE,
  part INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY(import_id, part, seq)
);
`,
  },
  {
    version: 28,
    name: "chat_overviews",
    sql: `
CREATE TABLE chat_overviews (
  import_id TEXT PRIMARY KEY REFERENCES chat_imports(id) ON DELETE CASCADE,
  depth TEXT NOT NULL,
  total INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'paused',
  draft TEXT
);
`,
  },
  {
    version: 29,
    name: "connected_chats",
    sql: `
-- A chat connected to a project. Every import or update of it is one row in chat_imports.
CREATE TABLE chat_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('claude','codex')),
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT '',
  next_byte INTEGER NOT NULL DEFAULT 0,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  start_memory TEXT,
  created_at TEXT NOT NULL,
  synced_at TEXT,
  UNIQUE(project_id, source_id)
);
ALTER TABLE chat_imports ADD COLUMN link_id TEXT REFERENCES chat_links(id) ON DELETE CASCADE;
ALTER TABLE chat_imports ADD COLUMN from_byte INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_imports ADD COLUMN next_byte INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chat_imports ADD COLUMN write_notes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE chat_imports ADD COLUMN counts TEXT NOT NULL DEFAULT '{}';
CREATE INDEX idx_chat_imports_link ON chat_imports(link_id);
DROP TABLE chat_overviews;
-- Writing the memories of one import, part by part.
CREATE TABLE chat_notes (
  import_id TEXT PRIMARY KEY REFERENCES chat_imports(id) ON DELETE CASCADE,
  total INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'paused',
  overview TEXT NOT NULL DEFAULT '',
  error TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  model TEXT
);
-- What an import did to the memories, so it can be taken back.
CREATE TABLE chat_import_memories (
  import_id TEXT NOT NULL REFERENCES chat_imports(id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  before_revision INTEGER NOT NULL,
  after_revision INTEGER NOT NULL,
  PRIMARY KEY(import_id, memory_id)
);
-- Files copied from the chat's folder into the project's folder.
CREATE TABLE chat_copies (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES chat_links(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running',
  added INTEGER NOT NULL DEFAULT 0,
  replaced INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`,
  },
  {
    version: 30,
    name: "workers",
    sql: `
-- Workers: helpers Brimtail starts for one job while an agent is busy (domains/workers.ts).
ALTER TABLE sessions ADD COLUMN worker TEXT;
ALTER TABLE managed_runs ADD COLUMN worker TEXT;
CREATE TABLE workers (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent      TEXT NOT NULL,
  number     INTEGER NOT NULL,
  name       TEXT NOT NULL,
  session_id TEXT NOT NULL,
  run_id     TEXT,
  job        TEXT NOT NULL CHECK (job IN ('review','task')),
  task_id    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  model      TEXT
);
CREATE INDEX idx_workers_project ON workers(project_id, status);
CREATE INDEX idx_workers_session ON workers(session_id);
CREATE INDEX idx_workers_task ON workers(task_id);
`,
  },
  {
    version: 31,
    name: "computer-control-and-setup",
    sql: `
-- Codex asked to use an app on your screen, and what you answered (computer.ts).
CREATE TABLE computer_requests (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent       TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  exe         TEXT NOT NULL,
  label       TEXT NOT NULL,
  why         TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','once','project','denied','ended')),
  told        INTEGER,
  created_at  TEXT NOT NULL,
  answered_at TEXT,
  expires_at  TEXT
);
CREATE INDEX idx_computer_requests ON computer_requests(status, project_id);
-- The setup checklist of a kind of project (NULL = the one Brimtail comes with).
ALTER TABLE rule_sets ADD COLUMN setup TEXT;
`,
  },
  {
    version: 32,
    name: "playbook-offers",
    sql: `
-- An agent thinks a playbook would help every project; you decide (playbooks.ts).
CREATE TABLE playbook_offers (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  playbook_id TEXT NOT NULL REFERENCES playbooks(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  offered_by  TEXT NOT NULL,
  why         TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at  TEXT NOT NULL,
  decided_at  TEXT
);
CREATE INDEX idx_playbook_offers ON playbook_offers(status, project_id);
CREATE INDEX idx_playbook_offers_playbook ON playbook_offers(playbook_id);
`,
  },
];
