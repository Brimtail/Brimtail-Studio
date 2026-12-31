export interface Chat {
  id: string;
  name: string;
  folder: string;
  updatedAt: string;
  bytes: number;
  source: "claude" | "codex";
  /** Already connected to this project. */
  link_id?: string | null;
}
export interface Preview {
  id: string;
  title: string;
  messages: number;
  files: number;
  images: string[];
  skipped: number;
  redacted: number;
  chars: number;
}
export interface Round {
  id: string;
  link_id: string;
  status: string;
  completed: number;
  total: number;
  first: boolean;
}
export interface Notes {
  status: string;
  completed: number;
  total: number;
  memories: number;
  error?: string | null;
  model?: string | null;
}
export interface Connection {
  state: "none" | "ready" | "waiting" | "connected";
  app: "claude" | "codex";
  folder: string;
  project_folder: string | null;
  command: string | null;
  last_activity_at: string | null;
  /** Does the chat's app refuse changes in the first folder? null: it can't, or there's nothing to guard. */
  backup_guarded: boolean | null;
}
export interface CopyState {
  running: boolean;
  done: number;
  total: number;
  failed: string[];
  error: string | null;
  last: { status: string; added: number; replaced: number; bytes: number; created_at: string } | null;
}
export type FolderState = "same" | "no_project_folder" | "missing" | "too_wide" | "ready";
export interface Scan {
  state: FolderState;
  from: string;
  to: string | null;
  added_count: number;
  changed_count: number;
  bytes: number;
  added: { path: string; size: number }[];
  changed: { path: string; size: number; newer_here: boolean }[];
  left_out: string[];
}
export interface LinkInfo {
  id: string;
  source: "claude" | "codex";
  name: string;
  folder: string;
  synced_at: string | null;
  folder_state: FolderState;
  connection: Connection;
  copy: CopyState;
  round: Round | null;
  notes: Notes | null;
  start_waiting: string | null;
  updates: number;
  messages: number;
  memories: number;
}
export interface Entry {
  ref: number;
  kind: string;
  text: string;
}
export interface Command {
  say: string;
  does: string;
}

export const appName = (source: "claude" | "codex") => (source === "claude" ? "Claude" : "Codex");
export const many = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : more}`;

export function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`;
  return bytes < 1073741824 ? `${(bytes / 1048576).toFixed(1)} MB` : `${(bytes / 1073741824).toFixed(1)} GB`;
}

/** `shownDate`: the date as the list shows it, so what you see is what you can search for. */
export function filterChats(chats: Chat[], query: string, shownDate: (iso: string) => string = () => "") {
  const q = query.trim().toLowerCase();
  return chats.filter((c) => [c.source, c.name, c.folder, c.updatedAt, shownDate(c.updatedAt), sizeLabel(c.bytes)].join(" ").toLowerCase().includes(q));
}

/** Is something of this chat still being worked on? (Then the page keeps looking.) */
export const isBusy = (l: LinkInfo) => ["running", "stopping"].includes(l.round?.status ?? "") || l.notes?.status === "running" || l.copy.running;

/** One line that says where a connected chat stands. */
export function progressText(l: LinkInfo): string {
  const r = l.round;
  if (r && r.status !== "done") {
    if (["running", "stopping"].includes(r.status)) return `Saving the chat: ${r.completed} of ${r.total} parts`;
    if (r.status === "changed") return "The chat's file changed in a way that can't be continued. Take this import back and do it again.";
    return `Stopped at ${r.completed} of ${r.total} parts`;
  }
  const n = l.notes;
  if (!n || n.status === "none") return "The chat is saved, no memories written yet";
  const part = `${n.completed} of ${n.total} parts, ${many(n.memories, "memory", "memories")}`;
  if (n.status === "running") return `Writing memories: ${part}`;
  if (n.status === "limit") return `Waiting for your ${appName(l.source)} usage to come back: ${part}`;
  if (n.status === "error") return `Stopped by a problem (${n.error ?? "unknown"}): ${part}`;
  if (n.status === "paused") return `Paused: ${part}`;
  return `Up to date: ${many(l.messages, "message")}, ${many(l.memories, "memory", "memories")}`;
}
