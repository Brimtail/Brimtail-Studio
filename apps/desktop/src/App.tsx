import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, Bell, Bot, Brain, CheckCheck, FolderGit2, Github, FolderKanban, Gauge, LayoutDashboard, ListTodo, MessagesSquare,
  Network, OctagonX, PanelLeft, AppWindow, BookOpen, MonitorPlay, Images, History, HeartPulse, BarChart3, CalendarClock, Play, LayoutTemplate, Library as LibraryIcon, ScrollText, Wand2, Plug, Plus, Settings as SettingsIcon, SlidersHorizontal, SquareTerminal, Users,
} from "lucide-react";
import { CommandPalette, type PaletteCommand } from "./components/CommandPalette";
import { useTray } from "./lib/tray";
import type { AppUpdate, NotificationItem, Project, Settings } from "@brimtail/shared-types";
import { connection, desktopNotify, onConnection, rpc, subscribe } from "./lib/api";
import { AppCtx, fmtTime, useRpc, type AppState } from "./lib/hooks";
import { Badge, Button, cn, Dialogs } from "./components/ui";
import { Sidebar } from "./components/Sidebar";
import { DEFAULT_SECTIONS, sectionsOf } from "./lib/sidebar";
import { accentFor } from "./lib/accent";
import { PageErrorBoundary } from "./components/ErrorBoundary";
import Overview from "./pages/Overview";
import GraphPage from "./pages/Graph";
import MemoryPage from "./pages/Memory";
import ChatPage from "./pages/Chat";
import ProjectsPage from "./pages/Projects";
import TasksPage from "./pages/Tasks";
import MonitorPage from "./pages/Monitor";
import UsagePage from "./pages/Usage";
import ActivityPage from "./pages/ActivityLog";
import FilesPage from "./pages/Files";
import TerminalPage from "./pages/Terminal";
import IntegrationsPage from "./pages/Integrations";
import SettingsPage from "./pages/Settings";
import TeamPage from "./pages/Team";
import ArtifactsPage from "./pages/Artifacts";
import TimeMachinePage from "./pages/TimeMachine";
import LiveWorkspacePage from "./pages/LiveWorkspace";
import HealthPage from "./pages/Health";
import AnalyticsPage from "./pages/Analytics";
import JobsPage from "./pages/Jobs";
import PlaybooksPage from "./pages/Playbooks";
import PreviewPage from "./pages/Preview";
import CanvasPage from "./pages/Canvas";
import LibraryPage from "./pages/Library";
import RulesPage from "./pages/Rules";
import SkillsPage from "./pages/Skills";
import { FirstSetup, TOUR, Tour } from "./components/FirstRun";
import { ComputerPopup } from "./components/ComputerControl";
import { applyThemeColors } from "./components/ThemeEditor";

const NAV = [
  { id: "overview", label: "Overview", icon: LayoutDashboard, el: Overview },
  { id: "graph", label: "Knowledge Graph", icon: Network, el: GraphPage },
  { id: "memory", label: "Memory Vault", icon: Brain, el: MemoryPage },
  { id: "chat", label: "Agent Chat", icon: MessagesSquare, el: ChatPage },
  { id: "team", label: "Team", icon: Users, el: TeamPage },
  { id: "projects", label: "Projects", icon: FolderKanban, el: ProjectsPage },
  { id: "tasks", label: "Task Manager", icon: ListTodo, el: TasksPage },
  { id: "monitor", label: "Agent Monitor", icon: Bot, el: MonitorPage },
  { id: "usage", label: "Usage Monitor", icon: Gauge, el: UsagePage },
  { id: "activity", label: "Activity Logs", icon: Activity, el: ActivityPage },
  { id: "files", label: "File Explorer", icon: FolderGit2, el: FilesPage },
  { id: "terminal", label: "Terminal", icon: SquareTerminal, el: TerminalPage },
  { id: "integrations", label: "Integrations", icon: Plug, el: IntegrationsPage },
  { id: "live", label: "Live Workspace", icon: MonitorPlay, el: LiveWorkspacePage },
  { id: "artifacts", label: "Artifacts", icon: Images, el: ArtifactsPage },
  { id: "timemachine", label: "Time Machine", icon: History, el: TimeMachinePage },
  { id: "health", label: "Project Health", icon: HeartPulse, el: HealthPage },
  { id: "analytics", label: "Analytics", icon: BarChart3, el: AnalyticsPage },
  { id: "jobs", label: "Scheduled Jobs", icon: CalendarClock, el: JobsPage },
  { id: "preview", label: "Web Preview", icon: AppWindow, el: PreviewPage },
  { id: "playbooks", label: "Playbooks", icon: BookOpen, el: PlaybooksPage },
  { id: "canvas", label: "Canvas", icon: LayoutTemplate, el: CanvasPage },
  { id: "library", label: "Shared Library", icon: LibraryIcon, el: LibraryPage },
  { id: "rules", label: "Rules", icon: ScrollText, el: RulesPage },
  { id: "skills", label: "Skills", icon: Wand2, el: SkillsPage },
  { id: "settings", label: "Settings", icon: SettingsIcon, el: SettingsPage },
] as const;

interface Toast { id: number; msg: string; kind: "info" | "error" | "success" }

export default function App() {
  const [bootError, setBootError] = useState<string | null>(null);
  const [online, setOnline] = useState(false);
  const [page, setPage] = useState<string>(() => localStorage.getItem("brimtail.page") ?? "overview");
  const [pageArg, setPageArg] = useState<string | null>(null);
  const [projectId, setProjectIdState] = useState<string | null>(() => localStorage.getItem("brimtail.project"));
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("brimtail.collapsed") === "1");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [showNotes, setShowNotes] = useState(false);
  const [palette, setPalette] = useState(false);
  const [editMenu, setEditMenu] = useState(false);
  const [setup, setSetup] = useState(false); // opened again from Settings
  const [tour, setTour] = useState<number | null>(null);
  // Ctrl+K (or Cmd+K) opens the command palette from anywhere.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  useEffect(() => {
    connection().catch((e) => setBootError(e.message));
    const unsub = onConnection(setOnline);
    const unsub2 = subscribe(() => {});
    return () => {
      unsub();
      unsub2();
    };
  }, []);

  const projects = useRpc<Project[]>(bootError ? null : "projects.list", {}, ["projects"]);
  const settings = useRpc<Settings>(bootError ? null : "settings.get", {}, ["settings", "halt"]);
  const notes = useRpc<NotificationItem[]>(bootError ? null : "notifications.list", { limit: 100 }, ["notifications"]);
  const unreadNotes = useRpc<{ count: number }>(bootError ? null : "notifications.unread", {}, ["notifications"]);

  const project = useMemo(() => {
    const list = projects.data ?? [];
    return list.find((p) => p.id === projectId) ?? list[0] ?? null;
  }, [projects.data, projectId]);
  // Questions from the agents waiting for the user, shown as a count next to "Team".
  const openDecisions = useRpc<unknown[]>(project ? "team.decisions" : null, { project_id: project?.id, open_only: true }, ["team"]);
  // Library offers from the agents waiting for you (all projects).
  const libraryOffers = useRpc<unknown[]>("library.proposals", {}, ["library"]);
  // Playbooks the agents suggest for every project (all projects).
  const playbookOffers = useRpc<unknown[]>("playbooks.offers", {}, ["team", "projects"]);
  /** Numbers on the side menu: only for things the agents are waiting on you for. */
  const badge = (id: string) =>
    id === "team" ? { n: openDecisions.data?.length ?? 0, title: "Decisions waiting for you" }
    : id === "library" ? { n: libraryOffers.data?.length ?? 0, title: "Library offers waiting for you" }
    : { n: id === "playbooks" ? playbookOffers.data?.length ?? 0 : 0, title: "Playbook suggestions waiting for you" };
  // Is there a newer Brimtail on its GitHub page? (no button until there is a page)
  const update = useRpc<AppUpdate>(bootError ? null : "updates.get", {}, ["updates"]);

  const toast = useCallback((msg: string, kind: Toast["kind"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 6000 : 3000);
  }, []);

  // Desktop pop-ups: only when the app isn't the window you're looking at (otherwise the bell
  // is enough), at most one every 10 s; anything that arrives meanwhile becomes one summary.
  useEffect(() => {
    const GAP_MS = 10_000;
    let lastShown = 0;
    let queued: { title: string; body: string }[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const show = () => {
      timer = null;
      if (!queued.length) return;
      const items = queued;
      queued = [];
      lastShown = Date.now();
      if (items.length === 1) desktopNotify(items[0].title, items[0].body);
      else desktopNotify(`${items.length} new notifications`, items.slice(0, 3).map((i) => i.title).join(" · ") + (items.length > 3 ? " …" : ""));
    };
    return subscribe((ev) => {
      const d = ev.data as any;
      if (ev.topic !== "notifications" || !d?.title || !d.desktop) return;
      if (document.hasFocus() && document.visibilityState === "visible") return;
      queued.push({ title: d.title, body: d.body ?? "" });
      if (timer) return;
      timer = setTimeout(show, Math.max(0, lastShown + GAP_MS - Date.now()));
    });
  }, []);

  // Theme + accent.
  useEffect(() => {
    const s = settings.data;
    if (!s) return;
    document.documentElement.classList.toggle("dark", s.theme === "dark");
    document.documentElement.style.setProperty("--accent", accentFor(s.accent, s.theme));
    applyThemeColors(s);
  }, [settings.data]);

  const fold = (v: boolean) => {
    setCollapsed(v);
    localStorage.setItem("brimtail.collapsed", v ? "1" : "0");
  };
  const startTour = () => {
    setPalette(false);
    setShowNotes(false);
    setEditMenu(false);
    setTour(0);
  };
  const seen = (v: Partial<Settings["first_run"]>) => state.updateSettings({ first_run: { ...settings.data!.first_run, ...v } }).catch((e) => toast(e.message, "error"));
  // A brand-new Brimtail starts with the setup, and the tour comes right after it.
  const firstTime = !!settings.data && !!projects.data && !settings.data.first_run.setup;
  const setupDone = () => {
    setSetup(false);
    if (firstTime) void seen({ setup: true });
    if (firstTime && !settings.data!.first_run.tour) startTour();
  };
  const state: AppState = {
    projects: projects.data ?? [],
    project,
    setProjectId: (id) => {
      setProjectIdState(id);
      localStorage.setItem("brimtail.project", id);
    },
    settings: settings.data ?? null,
    updateSettings: async (patch) => {
      settings.setData(await rpc<Settings>("settings.update", { patch }));
    },
    page,
    pageArg,
    go: (p, arg) => {
      setPage(p);
      setPageArg(arg ?? null);
      localStorage.setItem("brimtail.page", p);
    },
    show: (what) => (what === "setup" ? setSetup(true) : startTour()),
    toast,
  };

  useTray(state.go, !!settings.data?.close_to_tray);
  if (bootError)
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="max-w-md rounded-lg border border-line bg-panel p-6 text-center">
          <h1 className="text-base font-semibold">Brimtail couldn't start</h1>
          <p className="mt-2 text-muted">{bootError}</p>
        </div>
      </div>
    );

  const halted = settings.data?.halted;
  const Current = NAV.find((n) => n.id === page)?.el ?? Overview;
  const commands: PaletteCommand[] = [
    ...NAV.map((n) => ({ id: `go:${n.id}`, title: n.label, group: "Go to", icon: n.icon, keywords: sectionsOf(settings.data?.sidebar).concat(DEFAULT_SECTIONS).filter((g) => g.pages.includes(n.id)).map((g) => g.title).join(" "), run: () => state.go(n.id) })),
    ...state.projects.filter((p) => p.id !== project?.id).map((p) => ({ id: `proj:${p.id}`, title: `Switch to ${p.name}`, group: "Projects", icon: FolderKanban, keywords: "project switch", run: () => state.setProjectId(p.id) })),
    { id: "act:new-task", title: "New task", group: "Actions", icon: Plus, keywords: "create add", run: () => state.go("tasks", "new") },
    { id: "act:new-memory", title: "New memory", group: "Actions", icon: Plus, keywords: "create add", run: () => state.go("memory", "new") },
    { id: "act:chats", title: "Connected chats and Brimtail chat commands", group: "Actions", icon: Plug, keywords: "sync import update claude codex desktop brimtail check help", run: () => state.go("projects") },
    { id: "act:decisions", title: "Answer the agents' decisions", group: "Actions", icon: Users, keywords: "team inbox", run: () => state.go("team") },
    { id: "act:read", title: "Mark all notifications read", group: "Actions", icon: CheckCheck, run: () => rpc("notifications.read", {}) },
    { id: "act:sidebar", title: collapsed ? "Expand the sidebar" : "Collapse the sidebar", group: "Actions", icon: PanelLeft, run: () => fold(!collapsed) },
    { id: "act:menu", title: "Customize the sidebar", group: "Actions", icon: SlidersHorizontal, keywords: "menu move pages tabs sections hide", run: () => setEditMenu(true) },
    halted
      ? { id: "act:resume", title: "Resume agents (lift emergency stop)", group: "Actions", icon: Play, run: () => rpc("emergency.resume").then(() => toast("The stop is lifted. The agents wait until you send them a message", "success")) }
      : { id: "act:stop", title: "Emergency stop", hint: "blocks every agent", group: "Actions", icon: OctagonX, keywords: "halt kill", run: () => rpc("emergency.stop").then(() => toast("Emergency stop: all agent access blocked", "error")) },
  ];
  const u = update.data;
  const unread = unreadNotes.data?.count ?? 0;
  // What you saw in the bell list counts as read once you close it, so the number means "new since then".
  const toggleNotes = (open: boolean) => {
    setShowNotes(open);
    if (!open && unread) rpc("notifications.read", {}).catch(() => {});
  };

  return (
    <AppCtx.Provider value={state}>
      <div className="flex h-full">
        <Sidebar
          pages={NAV}
          page={page}
          go={state.go}
          badge={badge}
          saved={settings.data?.sidebar}
          save={(sidebar) => state.updateSettings({ sidebar }).catch((e) => toast(e.message, "error"))}
          collapsed={collapsed && !editMenu && tour === null}
          setCollapsed={fold}
          editing={editMenu}
          setEditing={setEditMenu}
          onSearch={() => setPalette(true)}
          tour={tour === null ? null : TOUR[tour]?.at ?? null}
        />

        {/* Main */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-panel px-4">
            <select
              className="h-8 max-w-60 rounded-md border border-line bg-panel-2 px-2 text-[13px] focus:outline-none"
              value={project?.id ?? ""}
              onChange={(e) => state.setProjectId(e.target.value)}
              aria-label="Current project"
            >
              {!state.projects.length && <option value="">No projects yet</option>}
              {state.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <span className="flex items-center gap-1.5 text-xs text-muted" title={online ? "Connected to the local studio core" : "Reconnecting…"}>
              <span className={cn("h-2 w-2 rounded-full", online ? "bg-emerald-500" : "bg-zinc-500 animate-pulse")} />
              {online ? "Local core" : "Connecting"}
            </span>
            <div className="flex-1" />
            {u?.repo && (
              <Button
                variant={u.available ? "primary" : "ghost"}
                size={u.available ? "sm" : "icon"}
                aria-label="Brimtail Studio on GitHub"
                title={u.available ? `Brimtail Studio ${u.latest} is out (you have ${u.version}). Opens its download page in your browser.` : "Open Brimtail Studio's page on GitHub in your browser"}
                onClick={() => rpc("updates.open").catch((e) => toast(e.message, "error"))}
              >
                <Github size={16} /> {u.available && `Update to ${u.latest}`}
              </Button>
            )}
            {halted && <Badge tone="red">All agents stopped</Badge>}
            <div className="relative">
              <Button variant="ghost" size="icon" onClick={() => toggleNotes(!showNotes)} aria-label="Notifications">
                <Bell size={16} />
              </Button>
              {unread > 0 && <span className="pointer-events-none absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white">{unread > 99 ? "99+" : unread}</span>}
            </div>
            {halted ? (
              <Button variant="primary" size="sm" onClick={() => rpc("emergency.resume").then(() => toast("The stop is lifted. The agents wait until you send them a message", "success"))}>
                <Play size={14} /> Resume
              </Button>
            ) : (
              <Button
                variant="danger"
                size="sm"
                data-tour="stop"
                title="Immediately block every agent call and stop running processes"
                onClick={() => rpc("emergency.stop").then((r: any) => toast(`Emergency stop: all agent access blocked${r.killed_processes ? `, ${r.killed_processes} process(es) stopped` : ""}`, "error"))}
              >
                <OctagonX size={14} /> Emergency stop
              </Button>
            )}
          </header>
          <main className="relative min-h-0 flex-1 overflow-auto">
            <PageErrorBoundary key={page + (project?.id ?? "")} name={NAV.find((n) => n.id === page)?.label ?? "this"}>
              <Current />
            </PageErrorBoundary>
          </main>
        </div>

        {/* Notification center */}
        {showNotes && (
          <div className="fixed inset-0 z-40" onClick={() => toggleNotes(false)}>
            <div className="fade-in absolute right-3 top-12 w-96 rounded-lg border border-line bg-panel shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between border-b border-line px-3 h-10">
                <span className="font-semibold">Notifications</span>
                <Button variant="ghost" size="sm" onClick={() => rpc("notifications.read", {})}>
                  Mark all read
                </Button>
              </div>
              <div className="max-h-[60vh] overflow-auto">
                {(notes.data ?? []).length === 0 && <p className="p-6 text-center text-xs text-muted">No notifications yet.</p>}
                {(notes.data ?? []).map((n) => (
                  <div key={n.id} className={cn("border-b border-line px-3 py-2.5", !n.read && "bg-accent/5")}>
                    <div className="flex items-center gap-2">
                      <span className={cn("h-1.5 w-1.5 rounded-full", n.level === "error" ? "bg-red-500" : n.level === "warning" ? "bg-yellow-500" : n.level === "success" ? "bg-emerald-500" : "bg-accent")} />
                      <span className="flex-1 font-medium">{n.title}</span>
                      <span className="text-[11px] text-muted">{fmtTime(n.created_at)}</span>
                    </div>
                    {n.body && <p className="mt-1 pl-3.5 text-xs text-muted">{n.body}</p>}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands} />

        {firstTime || setup ? <FirstSetup onDone={setupDone} /> : tour !== null && <Tour step={tour} setStep={setTour} onDone={() => (setTour(null), !settings.data?.first_run.tour && void seen({ tour: true }))} />}

        <Dialogs />
        {!bootError && <ComputerPopup />}

        {/* Toasts */}
        <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex flex-col gap-2">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={cn(
                "fade-in pointer-events-auto max-w-sm rounded-md border px-3 py-2 text-[13px] shadow-lg",
                t.kind === "error" ? "border-red-500/40 bg-red-950/90 text-red-100" : t.kind === "success" ? "border-emerald-500/30 bg-panel" : "border-line bg-panel",
              )}
            >
              {t.msg}
            </div>
          ))}
        </div>
      </div>
    </AppCtx.Provider>
  );
}
