import { closeReviewQuestions } from "./domains/reviewQuestions.js";
import { EventEmitter } from "node:events";
import type {
  Actor,
  ActivityLog,
  Message,
  NotificationCategory,
  NotificationItem,
  Settings,
  StudioEvent,
} from "@brimtail/shared-types";
import { NOTIFICATION_CATEGORIES } from "@brimtail/shared-types";
import { Db, json, newId, now } from "./db.js";
import { invalid } from "./errors.js";

/** Who is acting, for attribution and audit. */
export interface Actx {
  actor: Actor;
  sessionId: string | null;
}
export const USER: Actx = { actor: "user", sessionId: null };
export const SYSTEM: Actx = { actor: "system", sessionId: null };

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  accent: "#8b7cf6",
  halted: false,
  usage_thresholds: { info: 25, prepare_handoff: 10, stop_new_tasks: 5 },
  auto_resume: false,
  default_max_turns: 20,
  agent_time_limit_minutes: 60,
  require_memory_review: true,
  block_secrets: false,
  notifications: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, true])) as Settings["notifications"],
  graph: { animate: true, node_size: 6, link_strength: 1, show_labels: true },
  close_to_tray: false,
  dashboard: { widgets: [] },
  theme_custom: { dark: {}, light: {} },
  custom_tools: [],
  library_autofill: true,
  auto_fresh_starts: true,
  allowed_sites: [],
  codex_network: false,
  workers_per_agent: 1,
  sidebar: { sections: [], hidden: [] },
  profile: { name: "", picture: "" },
  check_updates: true,
  first_run: { setup: false, tour: false },
};

const PAGE_ID = /^[a-z]{1,30}$/;
/** Your side menu as saved: every page at most once, Settings never hidden (you'd need it to get back). */
function cleanSidebar(v: any): Settings["sidebar"] {
  const pages = new Set<string>();
  const ids = new Set<string>();
  const sections = (Array.isArray(v?.sections) ? v.sections : [])
    .filter((x: any) => typeof x?.id === "string" && /^[\w-]{1,40}$/.test(x.id) && !ids.has(x.id) && ids.add(x.id))
    .slice(0, 30)
    .map((x: any) => ({
      id: x.id,
      title: String(x.title ?? "").trim().slice(0, 40) || "Section",
      pages: (Array.isArray(x.pages) ? x.pages : []).filter((p: any) => typeof p === "string" && PAGE_ID.test(p) && !pages.has(p) && pages.add(p)),
    }));
  const hidden = [...new Set((Array.isArray(v?.hidden) ? v.hidden : []).filter((p: any) => typeof p === "string" && PAGE_ID.test(p) && p !== "settings"))].slice(0, 60) as string[];
  return { sections, hidden };
}

/** Your name, and a small picture (the app makes it small before sending it). */
function cleanProfile(v: any): Settings["profile"] {
  const picture = String(v?.picture ?? "");
  if (picture && (picture.length > 200_000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(picture))) throw invalid("That picture can't be used. Choose a PNG or JPG.");
  return { name: String(v?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40), picture };
}

export class Studio {
  readonly events = new EventEmitter();

  constructor(
    readonly db: Db,
    readonly dataDir: string,
  ) {
    this.events.setMaxListeners(100);
    this.seed();
    closeReviewQuestions(this);
  }

  private seed() {
    const t = now();
    // The first-launch setup is for new users: whoever already has projects knows the way.
    if (this.db.get("SELECT 1 FROM projects")) this.db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('first_run', '{\"setup\":true,\"tour\":true}')");
    this.db.run(
      "INSERT OR IGNORE INTO agents (id, name, provider, color, created_at) VALUES ('codex','Codex','OpenAI','#60a5fa',?), ('claude','Claude','Anthropic','#fb923c',?)",
      t,
      t,
    );
  }

  emit(ev: StudioEvent) {
    this.events.emit("event", ev);
  }

  /** Called when an agent's usage becomes available again after a limit (managed mode can resume it). */
  private usageListeners = new Set<(agent: "claude" | "codex") => void>();
  onUsageAvailable(fn: (agent: "claude" | "codex") => void) {
    this.usageListeners.add(fn);
    return () => this.usageListeners.delete(fn);
  }
  usageAvailable(agent: "claude" | "codex") {
    for (const fn of this.usageListeners) {
      try {
        fn(agent);
      } catch (e) {
        console.error("[core] usage listener failed", e);
      }
    }
  }

  /** Called after every stored message (managed mode uses it to wake agents). Listener errors are contained. */
  private messageListeners = new Set<(m: Message) => void>();
  onMessage(fn: (m: Message) => void) {
    this.messageListeners.add(fn);
    return () => this.messageListeners.delete(fn);
  }
  messageStored(m: Message) {
    for (const fn of this.messageListeners) {
      try {
        fn(m);
      } catch (e) {
        console.error("[core] message listener failed", e);
      }
    }
  }

  // ---------- audit log ----------
  log(
    a: Actx,
    projectId: string | null,
    action: string,
    target?: { type: string; id: string } | null,
    details: Record<string, unknown> = {},
  ) {
    this.db.run(
      "INSERT INTO activity_logs (project_id, actor, session_id, action, target_type, target_id, details, created_at) VALUES (?,?,?,?,?,?,?,?)",
      projectId,
      a.actor,
      a.sessionId,
      action,
      target?.type ?? null,
      target?.id ?? null,
      JSON.stringify(details),
      now(),
    );
    this.emit({ topic: "activity", project_id: projectId });
  }

  listActivity(opts: { projectId?: string | null; limit?: number; actor?: string; beforeId?: number; query?: string }): ActivityLog[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.projectId) {
      where.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.actor) {
      where.push("actor = ?");
      params.push(opts.actor);
    }
    if (opts.query) {
      where.push("instr(lower(action || ' ' || coalesce(target_type, '') || ':' || coalesce(target_id, '') || ' ' || details), lower(?)) > 0");
      params.push(opts.query);
    }
    if (opts.beforeId) {
      where.push("id < ?");
      params.push(opts.beforeId);
    }
    const rows = this.db.all<any>(
      `SELECT *, (SELECT worker FROM sessions x WHERE x.id = activity_logs.session_id) AS actor_name FROM activity_logs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`,
      ...params,
      Math.min(opts.limit ?? 200, 1000),
    );
    return rows.map((r) => ({ ...r, details: json(r.details, {}) }));
  }

  // ---------- settings ----------
  getSettings(): Settings {
    const rows = this.db.all<{ key: string; value: string }>("SELECT key, value FROM settings");
    const s: any = structuredClone(DEFAULT_SETTINGS);
    for (const r of rows) {
      const v = json(r.value, undefined);
      if (v === undefined) continue;
      if (typeof s[r.key] === "object" && s[r.key] !== null && !Array.isArray(s[r.key])) s[r.key] = { ...s[r.key], ...(v as object) };
      else s[r.key] = v;
    }
    return s;
  }

  updateSettings(patch: Partial<Settings>, a: Actx = USER): Settings {
    const allowed = Object.keys(DEFAULT_SETTINGS);
    this.db.tx(() => {
      for (let [k, v] of Object.entries(patch) as [string, unknown][]) {
        if (!allowed.includes(k)) continue;
        // Custom colours are applied as CSS values: keep only real colours and known variable names.
        if (k === "theme_custom") {
          const clean = (m: unknown) =>
            Object.fromEntries(Object.entries((m ?? {}) as Record<string, unknown>).filter(([n, c]) => /^--[a-z0-9-]{1,40}$/.test(n) && typeof c === "string" && /^#[0-9a-fA-F]{3,8}$/.test(c)));
          v = { dark: clean((v as any)?.dark), light: clean((v as any)?.light) };
        }
        if (k === "sidebar") v = cleanSidebar(v);
        if (k === "profile") v = cleanProfile(v);
        if (k === "check_updates") v = !!v;
        if (k === "first_run") v = { setup: !!(v as any)?.setup, tour: !!(v as any)?.tour };
        if (k === "workers_per_agent") v = Math.max(1, Math.min(3, Math.round(Number(v)) || 1));
        if (k === "usage_thresholds") {
          // Whole numbers 0-100; per-agent values only for real agents.
          const num = (x: unknown, d: number) => (Number.isFinite(Number(x)) ? Math.max(0, Math.min(100, Math.round(Number(x)))) : d);
          const clean = (t: any, d: any) => ({ info: num(t?.info, d.info), prepare_handoff: num(t?.prepare_handoff, d.prepare_handoff), stop_new_tasks: num(t?.stop_new_tasks, d.stop_new_tasks) });
          const base = clean(v, this.getSettings().usage_thresholds);
          const per: Record<string, unknown> = {};
          for (const ag of ["claude", "codex"]) if ((v as any)?.per_agent?.[ag]) per[ag] = clean((v as any).per_agent[ag], base);
          v = { ...base, ...(Object.keys(per).length ? { per_agent: per } : {}) };
        }
        if (k === "custom_tools") {
          // Only well-formed entries; names can't take over Brimtail's own connection.
          const list = Array.isArray(v) ? v : [];
          const seen = new Set<string>();
          v = list
            .filter((t: any) => typeof t?.name === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(t.name) && t.name.toLowerCase() !== "brimtail-studio" && typeof t?.command === "string" && t.command.trim())
            .filter((t: any) => !seen.has(t.name.toLowerCase()) && seen.add(t.name.toLowerCase()))
            .slice(0, 20)
            .map((t: any) => ({
              name: t.name,
              command: String(t.command).trim().slice(0, 500),
              args: (Array.isArray(t.args) ? t.args : []).map((x: unknown) => String(x).slice(0, 500)).slice(0, 30),
              description: String(t.description ?? "").slice(0, 500),
              agents: (Array.isArray(t.agents) ? t.agents : []).filter((a: unknown) => a === "claude" || a === "codex"),
              enabled: !!t.enabled,
            }));
        }
        if (k === "dashboard") {
          const ws = Array.isArray((v as any)?.widgets) ? (v as any).widgets : [];
          v = { widgets: ws.filter((w: any) => typeof w?.id === "string" && w.id.length < 40).slice(0, 40).map((w: any) => ({ id: w.id, span: [2, 3, 4, 6].includes(w.span) ? w.span : 2 })) };
        }
        this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", k, JSON.stringify(v));
      }
    });
    this.log(a, null, "settings.update", null, { keys: Object.keys(patch) });
    this.emit({ topic: "settings", project_id: null });
    return this.getSettings();
  }

  isHalted() {
    return this.getSettings().halted;
  }

  // ---------- notifications ----------
  /** True while a request from the user (the UI) is being handled synchronously. */
  inUserAction = false;
  static readonly DEDUPE_MS = 10 * 60_000;

  /**
   * Records a notification for the bell list. A desktop pop-up is only suggested when the
   * category is enabled AND it wasn't caused by the user's own action AND it isn't a repeat
   * of an unread notification from the last 10 minutes (repeats just refresh the existing one).
   */
  notify(
    projectId: string | null,
    category: NotificationCategory,
    title: string,
    body = "",
    level: NotificationItem["level"] = "info",
  ): NotificationItem {
    const since = new Date(Date.now() - Studio.DEDUPE_MS).toISOString();
    const dup = this.db.get<any>(
      "SELECT * FROM notifications WHERE read = 0 AND category = ? AND title = ? AND project_id IS ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
      category,
      title,
      projectId,
      since,
    );
    if (dup) {
      const t = now();
      this.db.run("UPDATE notifications SET body = ?, level = ?, created_at = ? WHERE id = ?", body, level, t, dup.id);
      const n: NotificationItem = { ...dup, body, level, created_at: t, read: false };
      this.emit({ topic: "notifications", project_id: projectId, data: { ...n, desktop: false } });
      return n;
    }
    const n: NotificationItem = { id: newId("ntf"), project_id: projectId, category, title, body, level, read: false, created_at: now() };
    this.db.run(
      "INSERT INTO notifications (id, project_id, category, title, body, level, read, created_at) VALUES (?,?,?,?,?,?,0,?)",
      n.id,
      projectId,
      category,
      title,
      body,
      level,
      n.created_at,
    );
    const enabled = this.getSettings().notifications[category] !== false;
    this.emit({ topic: "notifications", project_id: projectId, data: { ...n, desktop: enabled && !this.inUserAction } });
    return n;
  }

  listNotifications(opts: { unreadOnly?: boolean; limit?: number } = {}): NotificationItem[] {
    return this.db
      .all<any>(
        `SELECT * FROM notifications ${opts.unreadOnly ? "WHERE read = 0" : ""} ORDER BY created_at DESC LIMIT ?`,
        opts.limit ?? 200,
      )
      .map((r) => ({ ...r, read: !!r.read }));
  }

  /** How many you haven't read, counted over all of them (the list itself is cut off). */
  unreadNotifications(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) n FROM notifications WHERE read = 0")?.n ?? 0;
  }

  markNotificationsRead(ids: string[] | "all") {
    if (ids === "all") this.db.run("UPDATE notifications SET read = 1");
    else for (const id of ids) this.db.run("UPDATE notifications SET read = 1 WHERE id = ?", id);
    this.emit({ topic: "notifications", project_id: null });
  }
}
