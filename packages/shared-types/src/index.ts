// Shared types between the studio core service and the desktop UI.
// The core is the source of truth; these mirror the JSON it returns.

export const AGENT_IDS = ["codex", "claude"] as const;
export type AgentId = (typeof AGENT_IDS)[number];
/** Who performed an action: an agent, the human user, or the studio itself. */
export type Actor = AgentId | "user" | "system";

export const PERMISSIONS = [
  "memory.read",
  "memory.write",
  "messages",
  "tasks.read",
  "tasks.write",
  "handoffs",
  "usage.report",
  "files.lock",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const MEMORY_CATEGORIES = [
  "requirement",
  "preference",
  "instruction",
  "architecture_decision",
  "coding_convention",
  "completed_work",
  "progress",
  "known_bug",
  "bug_fix",
  "testing_result",
  "future_plan",
  "documentation",
  "agent_communication",
  "handoff",
  "lesson",
  "example",
] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const VERIFICATION = ["confirmed", "unverified", "assumption", "outdated", "conflicting"] as const;
export type Verification = (typeof VERIFICATION)[number];

export type ReviewStatus = "pending_review" | "approved" | "rejected";

export const TASK_STATUSES = [
  "backlog",
  "planned",
  "assigned",
  "in_progress",
  "blocked",
  "under_review",
  "testing",
  "completed",
  "failed",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["low", "medium", "high", "critical"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const AGENT_STATUSES = [
  "offline",
  "idle",
  "planning",
  "working",
  "testing",
  "reviewing",
  "waiting_for_approval",
  "blocked",
  "approaching_usage_limit",
  "usage_limit_reached",
  "paused",
  "completed",
] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const MESSAGE_KINDS = [
  "message",
  "task_assignment",
  "review_request",
  "review_result",
  "bug_report",
  "disagreement",
  "progress",
  "completion",
  "handoff_request",
  "blocker",
  "plan",
  "decision",
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const NOTIFICATION_CATEGORIES = [
  "task_completed",
  "agent_error",
  "approval_required",
  "usage_warning",
  "usage_limit",
  "usage_reset",
  "handoff_created",
  "handoff_accepted",
  "review_completed",
  "conflict",
  "agents_unavailable",
  "milestone",
  "health_check",
  "scheduled_job",
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export interface Project {
  id: string;
  name: string;
  description: string;
  root_path: string | null;
  requirements: string;
  progress: string;
  status: "active" | "archived";
  settings: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface Session {
  id: string;
  project_id: string;
  agent_id: AgentId;
  label: string;
  workspace: string | null;
  status: "authorized" | "revoked";
  activity_status: AgentStatus;
  current_activity: string | null;
  current_task_id: string | null;
  files_in_progress: string[];
  provider_session_ref: string | null;
  authorized_at: string;
  connected_at: string | null;
  last_activity_at: string | null;
  revoked_at: string | null;
  blockers_cleared_at?: string | null;
  permissions: Permission[];
  /** True for the session Brimtail Studio uses to run this agent automatically (managed mode). */
  managed: boolean;
  /** The CLI's own conversation id for managed runs. */
  cli_session: string | null;
  /** A worker's name ("Claude-Worker-1"): Brimtail started it for one job. Null for everyone else. */
  worker?: string | null;
}

export interface Memory {
  id: string;
  project_id: string;
  source_session_id: string | null;
  source_agent: Actor;
  title: string;
  content: string;
  category: MemoryCategory;
  tags: string[];
  verification: Verification;
  review_status: ReviewStatus;
  pinned: boolean;
  archived: boolean;
  revision: number;
  related_ids: string[];
  created_at: string;
  updated_at: string;
  /** The chat it was made in (agents' memories: the chat the user was working in). */
  conversation_id?: string | null;
  /** Files and images attached (artifact ids). */
  attachments?: string[];
  /** Your own labelled fields (e.g. status, skill, version), for filtering and sorting. */
  properties?: Record<string, string>;
  /** Where it sits in nested groups, e.g. "Game/Weapons/Sword" ("" = top level). */
  path?: string;
  /** Locked: the text is encrypted with your password; agents never see it. */
  locked?: boolean;
}

/** Ready-made layouts for common memories. */
export const MEMORY_TEMPLATES = {
  decision: { label: "Decision", category: "architecture_decision", content: `## Decision

## Why

## Options considered

## What it means for the work
`, properties: { status: "decided" } },
  bug: { label: "Bug", category: "known_bug", content: `## What happens

## Steps to reproduce

## Expected

## Notes
`, properties: { severity: "major", status: "open" } },
  bug_fix: { label: "Bug fix", category: "bug_fix", content: `## The bug

## Cause

## Fix

## How it was checked
`, properties: {} },
  test_result: { label: "Test result", category: "testing_result", content: `## What was run

## Result

## Failures
`, properties: { result: "passed" } },
  lesson: { label: "Lesson", category: "lesson", content: `## What happened

## What to do next time
`, properties: { skill: "" } },
  how_to: { label: "How-to", category: "documentation", content: `## Goal

## Steps

## Gotchas
`, properties: {} },
} as const;
export type MemoryTemplate = keyof typeof MEMORY_TEMPLATES;

export interface MemoryRevision {
  id: string;
  memory_id: string;
  revision: number;
  title: string;
  content: string;
  category: MemoryCategory;
  tags: string[];
  verification: Verification;
  changed_by: Actor;
  changed_by_session_id: string | null;
  created_at: string;
}

export interface AcceptanceCriterion {
  text: string;
  done: boolean;
}

export interface Task {
  id: string;
  project_id: string;
  title: string;
  description: string;
  priority: TaskPriority;
  status: TaskStatus;
  assigned_agent: AgentId | null;
  owner_session_id: string | null;
  /** The worker doing it right now, if one is. */
  owner_name?: string | null;
  acceptance_criteria: AcceptanceCriterion[];
  progress: string;
  progress_pct: number;
  related_files: string[];
  related_memories: string[];
  depends_on: string[];
  milestone: string | null;
  start_date: string | null;
  target_date: string | null;
  completion_override: boolean;
  /** Set when the task was started by one agent and handed to the other (that agent reviews it). */
  handed_off_from: AgentId | null;
  /** What kind of work this is; results are tracked per skill. */
  skill_area: SkillArea | null;
  /** "review": its only job is reviewing review_of (a task or artifact id); it completes by itself once both agents agree. */
  kind: "work" | "review";
  review_of: string | null;
  /** Result of the most recent review, if any. */
  last_review: { verdict: "requested" | "approved" | "changes_requested"; by: Actor; at: string } | null;
  created_by: Actor;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface TaskEvent {
  id: string;
  task_id: string;
  kind: string;
  actor: Actor;
  /** The worker that did it, if one did. */
  actor_name?: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

export interface Conversation {
  id: string;
  project_id: string;
  title: string;
  kind: "direct" | "group" | "review" | "handoff";
  max_turns: number;
  turn_count: number;
  status: "open" | "closed" | "limit_reached";
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  project_id: string;
  conversation_id: string;
  sender: Actor;
  sender_session_id: string | null;
  /** Set when a worker sent it ("Claude-Worker-1"); sender is then the AI it works for. */
  sender_name?: string | null;
  recipient: Actor | null;
  kind: MessageKind;
  body: string;
  metadata: Record<string, unknown>;
  created_at: string;
  read_by: Actor[];
  /** The thread this message replies to (always the thread's first message), or null. */
  reply_to: string | null;
  /** How many replies this message has (only for a thread's first message). */
  reply_count?: number;
}

export interface Handoff {
  id: string;
  project_id: string;
  task_id: string | null;
  from_agent: AgentId;
  from_session_id: string | null;
  to_agent: AgentId;
  status: "pending" | "accepted" | "rejected" | "cancelled";
  reason: string;
  package: HandoffPackage;
  checkpoint_id: string | null;
  review_notes: string | null;
  created_at: string;
  accepted_at: string | null;
  /** What the receiving agent checked before accepting (see HandoffValidation). */
  validation: HandoffValidation | null;
  /** When the receiving agent actually started on the handed-over work. */
  resumed_at: string | null;
  /** Requested → checkpoint → packaged → validated → transferred → resumed. */
  stages: { name: string; done: boolean; at: string | null; detail?: string }[];
}

export interface HandoffValidation {
  /** Files from the package the agent opened and confirmed. */
  files_checked: string[];
  /** Files in the package that Brimtail couldn't find in the project folder. */
  missing_files: string[];
  /** The tests it ran (or read) and what they showed. */
  tests: string;
  /** What it will do first. */
  next_action: string;
  /** Questions or doubts about the package (sent to the other agent). */
  concerns: string[];
}

export interface HandoffPackage {
  project: { id: string; name: string; requirements: string; progress: string };
  task: Task | null;
  completed_work: string;
  unfinished_work: string;
  modified_files: string[];
  relevant_memories: { id: string; title: string; category: string; verification: string }[];
  known_bugs: { id: string; title: string }[];
  testing_results: { id: string; title: string }[];
  blockers: string[];
  next_steps: string[];
  git_ref: string | null;
  /** The objective the work belongs to (the agreed plan's, if there is one). */
  objective?: string;
  /** Tasks waiting for a review, and who has to do it. */
  required_reviews?: { id: string; title: string; reviewer: AgentId | "user" }[];
  /** The single next thing the receiving agent should do. */
  recommended_next_action?: string;
}

export interface Checkpoint {
  id: string;
  project_id: string;
  task_id: string | null;
  session_id: string | null;
  agent: Actor;
  summary: string;
  git_ref: string | null;
  state: Record<string, unknown>;
  created_at: string;
}

export interface UsageSnapshot {
  id: string;
  agent_id: AgentId;
  source: "agent_report" | "limit_error" | "manual" | "adapter";
  /** 5-hour window. */
  percent_remaining: number | null;
  weekly_percent_remaining: number | null;
  weekly_reset_at: string | null;
  remaining_text: string | null;
  reset_at: string | null;
  limit_reached: boolean;
  note: string | null;
  created_at: string;
}

export interface UsageStatus {
  agent_id: AgentId;
  /** The LOWER of the two windows (what warnings are based on), or null if neither is known. */
  percent_remaining: number | null;
  /** 5-hour window. */
  session_percent_remaining: number | null;
  weekly_percent_remaining: number | null;
  weekly_reset_at: string | null;
  /** Which window is closer to running out. */
  tightest: "5-hour" | "weekly" | null;
  /** Reset time of the tightest limit (the one shown next to the percentage). */
  tightest_reset_at?: string | null;
  remaining_text: string | null;
  reset_at: string | null;
  limit_reached: boolean;
  level: "unknown" | "ok" | "info" | "prepare_handoff" | "stop_new_tasks" | "limit_reached";
  last_update: string | null;
  last_successful_execution: string | null;
  availability: "available" | "limited" | "unavailable" | "unknown";
}

export interface NotificationItem {
  id: string;
  project_id: string | null;
  category: NotificationCategory;
  title: string;
  body: string;
  level: "info" | "warning" | "error" | "success";
  read: boolean;
  created_at: string;
}

export interface ActivityLog {
  id: number;
  project_id: string | null;
  actor: Actor;
  /** The worker that did it, if one did. */
  actor_name?: string | null;
  session_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

export interface FileLock {
  id: string;
  project_id: string;
  path: string;
  session_id: string | null;
  agent: Actor;
  /** The worker that holds it, if one does. */
  holder_name?: string | null;
  exclusive: boolean;
  reason: string;
  created_at: string;
  expires_at: string | null;
}

export interface AdapterInfo {
  id: AgentId;
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
  verified_capabilities: string[];
  notes: string;
}

// ---------- Knowledge graph ----------

export const GRAPH_NODE_TYPES = [
  "project",
  "agent",
  "session",
  "memory",
  "decision",
  "bug",
  "solution",
  "documentation",
  "test",
  "task",
  "file",
  "message",
  "handoff",
  "checkpoint",
  "conversation",
  "attachment",
  "lesson",
  "example",
] as const;
export type GraphNodeType = (typeof GRAPH_NODE_TYPES)[number];

export interface GraphNode {
  id: string;
  type: GraphNodeType;
  label: string;
  color: string;
  agent: Actor | null;
  session_id: string | null;
  created_at: string | null;
  /** Underlying entity reference, used by the inspector. */
  ref: { kind: string; id: string };
  meta: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface GraphData {
  project_id: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Default graph colours from the spec (section 5). */
export const NODE_COLORS = {
  shared_memory: "#a78bfa",
  codex: "#60a5fa",
  claude: "#fb923c",
  completed: "#4ade80",
  bug: "#f87171",
  pending: "#facc15",
  decision: "#f472b6",
  file: "#9ca3af",
  project: "#f5f5f5",
  conversation: "#38bdf8",
  lesson: "#34d399",
  example: "#fbbf24",
} as const;

// ---------- Live events pushed to the UI ----------

export interface StudioEvent {
  topic:
    | "projects"
    | "sessions"
    | "memories"
    | "tasks"
    | "messages"
    | "handoffs"
    | "usage"
    | "notifications"
    | "activity"
    | "locks"
    | "integrations"
    | "updates"
    | "computer"
    | "settings"
    | "terminal"
    | "managed"
    | "halt"
    | "team"
    | "artifacts"
    | "snapshots"
    | "health"
    | "jobs"
    | "preview"
    | "browser"
    | "canvas"
    | "library";
  project_id: string | null;
  data?: unknown;
}

/** Per-project managed mode settings (stored in the project's settings). */
export interface ManagedSettings {
  enabled: boolean;
  agents: Record<AgentId, boolean>;
  /** safe: edit files in the project + run Python only. full: no permission checks (trusted projects only). */
  permission: "safe" | "full";
  /** Most automatic runs per agent per hour before managed mode pauses itself. 0 = unlimited. */
  max_runs_per_hour: number;
  /** Longest a single run may take, in minutes. 0 = unlimited. */
  run_minutes: number;
  /** Stop a run that has printed nothing for this many minutes (stalled). 0 = off. */
  stall_minutes: number;
  /** Pause managed mode after this many automatic runs in a row with no task or memory progress. 0 = off. */
  loop_limit: number;
  /** Which model (and how much thinking) each agent runs with. Empty = the CLI's own default. */
  models: Record<AgentId, AgentModelChoice>;
  /** While an agent is busy, Brimtail starts workers for its waiting reviews and ready tasks. */
  workers: boolean;
}

/** A worker that is running now. */
export interface WorkerInfo {
  id: string;
  name: string;
  agent: AgentId;
  job: "review" | "task";
  session_id: string;
  task_id: string;
  title: string;
  model: string | null;
  started_at: string;
}

export interface AgentModelChoice {
  /** e.g. "sonnet", "opus" for Claude; "gpt-6-astra" for Codex. "" = the CLI's default. */
  model: string;
  /** Reasoning effort, e.g. "low" | "medium" | "high". "" = the CLI's default. */
  effort: string;
}

/** Models the Managed panel offers for each agent. */
export interface ModelOptions {
  agent: AgentId;
  models: { id: string; label: string; efforts: string[]; note?: string }[];
  /** What the CLI uses when nothing is picked (if known). */
  cli_default: { model: string | null; effort: string | null };
}

export interface ManagedRun {
  id: string;
  project_id: string;
  agent: AgentId;
  /** The worker's name, when it was a worker's run. */
  worker?: string | null;
  session_id: string | null;
  reason: string;
  status: "running" | "succeeded" | "failed" | "stopped" | "timed_out" | "limit_reached";
  cli_session: string | null;
  result: string | null;
  error: string | null;
  output_tail: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  started_at: string;
  finished_at: string | null;
  /** What Brimtail asked for (null = the CLI's default) and what the CLI itself reported using. */
  model_requested?: string | null;
  effort_requested?: string | null;
  model_reported?: string | null;
  effort_reported?: string | null;
}

export interface ManagedState {
  settings: ManagedSettings;
  agents: Record<AgentId, { running: boolean; queued: boolean; run_id: string | null; cli_installed: boolean; paused_reason: string | null; resume_try: number | null }>;
  /** Workers running in this project right now. */
  workers: WorkerInfo[];
  /** Set when the loop breaker paused this project; cleared by the user. */
  loop_paused: string | null;
  /** When you paused this project's agents (null = not paused). */
  paused_at: string | null;
  /** You used Emergency stop: nothing starts until you send a message (null = not stopped). */
  stopped_at?: string | null;
  /** Set when Brimtail paused it rather than you (e.g. "Brimtail was closed"). */
  paused_reason?: string | null;
  runs: ManagedRun[];
}

export interface Settings {
  theme: "dark" | "light";
  accent: string;
  halted: boolean;
  /** The defaults, plus each agent's own values (per_agent) when you set them separately. */
  usage_thresholds: UsageThresholds & { per_agent?: Partial<Record<AgentId, UsageThresholds>> };
  auto_resume: boolean;
  default_max_turns: number;
  agent_time_limit_minutes: number;
  require_memory_review: boolean;
  /** Reject text that looks like a password/API key/token. Off by default. */
  block_secrets: boolean;
  notifications: Record<NotificationCategory, boolean>;
  graph: {
    animate: boolean;
    node_size: number;
    link_strength: number;
    show_labels: boolean;
    /** How the graph looks (see apps/desktop/src/graph/look.ts). Missing = the defaults. */
    style?: string;
    three_d?: boolean;
    motion?: string;
    quality?: string;
    tint?: string;
    logo_brightness?: number;
  };
  /** Closing the window keeps Brimtail running in the system tray. Off by default. */
  close_to_tray: boolean;
  /** Overview widgets in order, with their width (columns out of 6). Empty = the default layout. */
  dashboard: { widgets: { id: string; span: number }[] };
  /** Your own colours per theme (CSS variable -> colour). Empty = the built-in palette. */
  theme_custom: { dark: Record<string, string>; light: Record<string, string> };
  /** Apps you connected yourself (any MCP server): given to the chosen agents in their automatic runs. */
  custom_tools: CustomTool[];
  /** Start agents in a new CLI conversation when one gets big or a task is done (saves usage). */
  auto_fresh_starts: boolean;
  /** Websites agents' shell commands may reach, on top of Brimtail's own list (GitHub, npm, Roblox docs...). */
  allowed_sites: string[];
  /** Codex's shell gets internet access. It can't be limited per website, so it's off by default. */
  codex_network: boolean;
  /** Most workers at the same time for each AI (1 to 3), in projects where Workers is on. */
  workers_per_agent: number;
  /** Every memory of every project also goes into the shared library (with where it came from). */
  library_autofill: boolean;
  /** Your own side menu: its sections in order, and the pages you hid. No sections = the built-in menu. */
  sidebar: { sections: SidebarSection[]; hidden: string[] };
  /** How you look in Brimtail. Only for you: the agents still call you "the user". */
  profile: { name: string; picture: string };
  /** Look on Brimtail's GitHub page now and then for a newer version. */
  check_updates: boolean;
  /** What a new user sees once: the setup, then the tour. */
  first_run: { setup: boolean; tour: boolean };
}

export interface SidebarSection {
  id: string;
  title: string;
  /** The pages in it, in order. */
  pages: string[];
}

/** This Brimtail Studio, and the newest one on its GitHub page (repo null = there's no page yet). */
export interface AppUpdate {
  version: string;
  repo: string | null;
  latest: string | null;
  available: boolean;
  checked_at: string | null;
}

/** The small AI model behind search by meaning. It runs on this PC. */
export interface SearchAi {
  available: boolean;
  model: string;
  page: string;
  /** Bytes to download. */
  size: number;
  /** 0-100 while it's being added. */
  progress: number | null;
  error: string | null;
}

/** Claude Code or Codex, as the setup shows it. signed_in is null when that can't be told. */
export interface AgentSetup {
  agent: AgentId;
  name: string;
  installed: boolean;
  version: string | null;
  signed_in: boolean | null;
}

/** A sign-in you started: waiting for you in the browser, or how it ended. */
export interface SignIn {
  agent: AgentId;
  status: "waiting" | "done" | "failed";
}

/** An MCP server you added in Integrations → Your tools. */
export interface CustomTool {
  /** Letters, digits, - and _ (it becomes the tool's name for the agents). */
  name: string;
  /** The program that starts the MCP server (e.g. npx, uvx, python, or a full path). */
  command: string;
  args: string[];
  /** What it does, in a sentence: Brimtail learns the agents' abilities from it. */
  description: string;
  agents: AgentId[];
  enabled: boolean;
}

// ---------------- team collaboration ----------------

export const SKILL_AREAS = [
  "architecture", "frontend", "backend", "testing", "debugging", "security", "documentation", "design", "devops", "data", "research",
  "ui", "image_generation", "3d_modeling", "animation", "game_scripting", "level_design", "other",
  "vfx", "rigging", "planning", "general",
] as const;

/** What an installed plugin, skill, MCP server or tool is good for (learned from its name and its own description). */
export const ABILITIES = [
  "image_generation", "3d_modeling", "animation", "blender", "roblox", "game_scripting", "browser_testing", "desktop_control",
  "documents", "design", "visualization", "code_review", "research", "planning", "web_frontend", "testing",
] as const;
export type Ability = (typeof ABILITIES)[number];
export interface AbilityEvidence {
  ability: Ability;
  /** What gives it: e.g. { kind: "skill", name: "imagegen", says: "Generate or edit raster images…" }. */
  from: { kind: "tool" | "plugin" | "skill" | "mcp_server" | "track_record"; name: string; says?: string }[];
}
export type SkillArea = (typeof SKILL_AREAS)[number];

export interface CapabilityTool {
  name: string;
  kind: "tool" | "plugin" | "skill" | "mcp_server" | "model_feature";
  description: string;
}

/** What an agent says it can do in this project. Self-reported: Brimtail can't see inside the agent. */
export interface CapabilityCard {
  project_id: string;
  agent_id: AgentId;
  tools: CapabilityTool[];
  strengths: string[];
  limitations: string[];
  notes: string;
  updated_at: string;
}

export type PlanStatus = "proposed" | "changes_requested" | "agreed" | "rejected" | "superseded" | "needs_user";

export interface PlanTask {
  title: string;
  description?: string;
  assigned_agent: AgentId;
  acceptance_criteria: string[];
  skill_area?: SkillArea;
  priority?: TaskPriority;
  /** Indexes (0-based) of other tasks in this plan that must finish first. */
  depends_on?: number[];
  /** A review task: index of the plan task whose work it reviews. */
  reviews?: number;
  /** What it produces. */
  deliverable?: string;
  /** Abilities it needs (Brimtail checks the assignee has them, or why not). */
  needs?: Ability[];
  /** Why this agent, with evidence (abilities, plugins, track record). */
  why?: string;
  /** Rough size. */
  size?: "S" | "M" | "L";
  /** Which milestone it belongs to (a name from the plan's milestones). */
  milestone?: string;
  /** Anything to install or download for it: you approve these before work starts. */
  installs?: string[];
}

export interface PlanMilestone {
  name: string;
  /** The gate: what must be true before the next milestone starts. */
  done_when: string;
}

export interface PlanCheck {
  level: "blocking" | "warning";
  task?: number;
  text: string;
}

export interface Plan {
  id: string;
  project_id: string;
  title: string;
  objective: string;
  /** Every task is done and the final summary was sent. */
  finished?: boolean;
  approach: string;
  roles: Partial<Record<AgentId, string>>;
  tasks: PlanTask[];
  milestones?: PlanMilestone[];
  /** Brimtail's check of the plan: blocking problems must be fixed before it can be agreed. */
  checks?: PlanCheck[];
  status: PlanStatus;
  proposed_by: string;
  round: number;
  supersedes: string | null;
  responses: { agent: string; verdict: "agree" | "request_changes" | "reject" | "user_approved" | "user_changes"; notes: string; at: string }[];
  created_task_ids: string[];
  created_at: string;
  updated_at: string;
}

export const FINDING_SEVERITIES = ["blocking", "major", "minor", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export interface ReviewFinding {
  /** The reviewer couldn't check it: not a fault, so it doesn't count against anyone. */
  unverified?: number;
  id: string;
  project_id: string;
  task_id: string;
  reviewer: string;
  severity: FindingSeverity;
  title: string;
  details: string;
  file: string | null;
  line: number | null;
  proposed_fix: string | null;
  /** open → (author) fixed | disputed → (reviewer approves) resolved */
  status: "open" | "fixed" | "disputed" | "resolved";
  response: string | null;
  /** The skill-journal lesson this finding repeats (a mistake made before). */
  repeat_of?: string | null;
  created_at: string;
  updated_at: string;
}

export const DECISION_KINDS = ["disagreement", "missing_requirement", "risky_action", "plan_approval", "review_deadlock", "needs_input", "concept_approval", "other"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export interface Decision {
  id: string;
  project_id: string;
  kind: DecisionKind;
  title: string;
  question: string;
  context: string;
  options: { label: string; description?: string; by?: string }[];
  raised_by: string;
  ref_type: string | null;
  ref_id: string | null;
  status: "open" | "answered" | "cancelled";
  answer: string | null;
  answer_notes: string | null;
  created_at: string;
  answered_at: string | null;
  /** Artifact ids shown with the question (e.g. concept images to approve). */
  attachments?: string[];
}

export interface CollabSettings {
  /** approve_plans: you approve every agreed plan. risky_only: agents ask you only for risky actions. autonomous: agents decide within their permissions. */
  approval_policy: "approve_plans" | "risky_only" | "autonomous";
  /** Plan proposal rounds before Brimtail asks you to settle it. */
  max_planning_rounds: number;
  /** "Changes requested" rounds on one task before Brimtail asks you to settle it. */
  max_review_rounds: number;
  /** Agents share their skills at the start of new work (and confirm they're connected). */
  capability_checkin: boolean;
  /** What agents do shows up in chat as Brimtail notices to you: off, key events only, or everything. Never wakes an agent. */
  chat_activity: "off" | "key" | "all";
}

/** One completed task, scored from evidence (never from the agent's own opinion). */
export interface Scorecard {
  task_id: string;
  title: string;
  agent_id: AgentId;
  skill_area: SkillArea | "unspecified";
  completed_at: string;
  score: number;
  breakdown: { reason: string; points: number }[];
  criteria: { met: number; total: number; override: boolean };
  review_rounds: number;
  findings: Record<FindingSeverity, number>;
  reopened: number;
  user_verdict: "approved" | "changes_requested" | null;
  /** How often the user asked for changes (their last verdict can still be "approved"). */
  user_changes: number;
  self_rating: number | null;
  /** Self rating x10 minus the evidence score: positive = rated itself higher than the evidence. */
  calibration: number | null;
  handed_off_from: AgentId | null;
  minutes: number | null;
  /** Findings on this task that repeated a mistake already in the skill journal. */
  repeat_mistakes?: number;
}

export interface TrackRecord {
  agent_id: AgentId;
  /** "all" = every task by this agent; otherwise one skill area. */
  skill_area: SkillArea | "unspecified" | "all";
  tasks: number;
  avg_score: number | null;
  avg_review_rounds: number | null;
  blocking_findings: number;
  reopened: number;
  avg_calibration: number | null;
  /** Fewer than 3 tasks: shown as "not enough data" rather than a score. */
  enough_data: boolean;
  /** Average of the latest 3 scores minus the first 3 (needs 4+ tasks): positive = getting better. */
  trend?: number | null;
  /** Review findings that repeated a mistake already in the skill journal. */
  repeat_mistakes?: number;
}

/** One lesson or example handed to an agent when it claims a task. */
export interface ServedLesson {
  id: string;
  kind: "lesson" | "example";
  skill: string;
  title: string;
  text: string;
  /** How many times this mistake has come up. */
  repeats: number;
  severity: string;
  files?: string[];
}

/** What Brimtail hands over with a task: the mistakes not to repeat and the best past examples. */
export interface TaskLessons {
  skill: string;
  checklist: ServedLesson[];
  examples: ServedLesson[];
  note: string;
}

// ---------------- Phase 6: artifacts, Time Machine, health, analytics, jobs ----------------

export const ARTIFACT_KINDS = ["image", "mockup", "screenshot", "log", "diff", "test_result", "document", "other"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export type ArtifactStatus = "in_review" | "approved" | "changes_requested" | "archived";

export interface ArtifactVersion {
  id: string;
  artifact_id: string;
  version: number;
  source_path: string | null;
  mime: string;
  size: number;
  sha1: string;
  note: string;
  created_by: Actor;
  created_at: string;
}

export interface ArtifactReview {
  id: string;
  artifact_id: string;
  version: number;
  reviewer: Actor;
  verdict: "approved" | "changes_requested" | "comment";
  comment: string;
  created_at: string;
}

export interface Artifact {
  id: string;
  project_id: string;
  title: string;
  kind: ArtifactKind;
  task_id: string | null;
  created_by: Actor;
  status: ArtifactStatus;
  /** false = shared as evidence (no review). */
  needs_review?: boolean;
  version: number;
  created_at: string;
  updated_at: string;
  versions?: ArtifactVersion[];
  reviews?: ArtifactReview[];
}

export type SnapshotKind = "manual" | "auto" | "checkpoint" | "before_restore" | "scheduled";

export interface Snapshot {
  id: string;
  project_id: string;
  label: string;
  kind: SnapshotKind;
  created_by: Actor;
  checkpoint_id: string | null;
  file_count: number;
  total_size: number;
  skipped: number;
  created_at: string;
}

export interface SnapshotCompare {
  from: string;
  to: string;
  added: string[];
  removed: string[];
  modified: string[];
  unchanged: number;
}

export interface HealthRun {
  id: string;
  project_id: string;
  kind: "tests" | "audit";
  command: string;
  ok: boolean;
  summary: Record<string, unknown>;
  output_tail: string;
  duration_ms: number;
  created_at: string;
}

export interface HealthMetric {
  key: "tests" | "reviews" | "tasks" | "security" | "docs";
  label: string;
  weight: number;
  /** null = unknown: not counted in the total. */
  score: number | null;
  formula: string;
  detail: string;
}

export interface ProjectHealth {
  score: number | null;
  known_weight: number;
  metrics: HealthMetric[];
  info: { label: string; value: string | number | null; detail: string }[];
  config: HealthConfig;
  last_runs: { tests: HealthRun | null; audit: HealthRun | null };
}

export interface HealthConfig {
  test_command: string;
}

export const JOB_KINDS = ["snapshot", "tests", "audit", "backup", "agent_prompt"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface ScheduledJob {
  id: string;
  project_id: string;
  name: string;
  kind: JobKind;
  /** Either every N minutes, or daily at a local time (optionally only on some weekdays, 0 = Sunday). */
  every_minutes: number | null;
  at_time: string | null;
  weekdays: number[];
  agent: AgentId | null;
  prompt: string;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string | null;
  last_status: "ok" | "failed" | "skipped" | null;
  last_output: string;
  created_at: string;
  updated_at: string;
}

/** % left at which an agent gets a warning, hands off, and stops starting new tasks. */
export interface UsageThresholds {
  info: number;
  prepare_handoff: number;
  stop_new_tasks: number;
}

/** This agent's thresholds: its own values if you set them, otherwise the shared ones. */
export function thresholdsFor(settings: { usage_thresholds: Settings["usage_thresholds"] }, agent: AgentId): UsageThresholds {
  const base = settings.usage_thresholds;
  const own = base.per_agent?.[agent];
  return {
    info: own?.info ?? base.info,
    prepare_handoff: own?.prepare_handoff ?? base.prepare_handoff,
    stop_new_tasks: own?.stop_new_tasks ?? base.stop_new_tasks,
  };
}
