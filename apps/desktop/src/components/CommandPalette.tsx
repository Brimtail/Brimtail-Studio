// Ctrl+K: jump to any page, project, task, memory or conversation, or run a common action.
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Brain, CornerDownLeft, FolderKanban, ListTodo, MessagesSquare, Search, Zap } from "lucide-react";
import type { Conversation, Memory, Task } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { useApp, useRpc } from "../lib/hooks";
import { cn } from "./ui";

export interface PaletteCommand {
  id: string;
  title: string;
  hint?: string;
  group: string;
  icon?: ComponentType<{ size?: number; className?: string }>;
  keywords?: string;
  run: () => void;
}

/** Loose match: every typed word appears somewhere in the title, hint or keywords. */
const matches = (q: string, c: { title: string; hint?: string; keywords?: string }) => {
  const hay = `${c.title} ${c.hint ?? ""} ${c.keywords ?? ""}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
};

export function CommandPalette({ open, onClose, commands }: { open: boolean; onClose: () => void; commands: PaletteCommand[] }) {
  const { project, go } = useApp();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tasks = useRpc<Task[]>(open && project ? "tasks.list" : null, { project_id: project?.id }, ["tasks"]);
  const convs = useRpc<Conversation[]>(open && project ? "conversations.list" : null, { project_id: project?.id }, ["messages"]);
  const [mems, setMems] = useState<Memory[]>([]);

  useEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
      setTimeout(() => input.current?.focus(), 0);
    }
  }, [open]);

  // Memory search goes to the server (full text), lightly debounced.
  useEffect(() => {
    if (!open || !project || q.trim().length < 2) return setMems([]);
    const t = setTimeout(() => {
      rpc<Memory[]>("memories.search", { project_id: project.id, query: q, limit: 8 }).then(setMems).catch(() => setMems([]));
    }, 150);
    return () => clearTimeout(t);
  }, [q, open, project?.id]);

  const items = useMemo(() => {
    const out: PaletteCommand[] = commands.filter((c) => !q.trim() || matches(q, c));
    if (q.trim()) {
      for (const t of (tasks.data ?? []).filter((t) => matches(q, { title: t.title, hint: t.status })).slice(0, 8))
        out.push({ id: `task:${t.id}`, title: t.title, hint: t.status.replace(/_/g, " "), group: "Tasks", icon: ListTodo, run: () => go("tasks", t.id) });
      for (const m of mems) out.push({ id: `mem:${m.id}`, title: m.title, hint: m.category.replace(/_/g, " "), group: "Memories", icon: Brain, run: () => go("memory", m.id) });
      for (const c of (convs.data ?? []).filter((c) => matches(q, { title: c.title })).slice(0, 5))
        out.push({ id: `conv:${c.id}`, title: c.title, hint: "conversation", group: "Conversations", icon: MessagesSquare, run: () => go("chat", c.id) });
    }
    return out.slice(0, 60);
  }, [commands, q, tasks.data, mems, convs.data, go]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!open) return null;
  const run = (c?: PaletteCommand) => {
    if (!c) return;
    onClose();
    c.run();
  };
  let lastGroup = "";
  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 pt-[12vh]" onMouseDown={onClose}>
      <div className="fade-in w-full max-w-xl overflow-hidden rounded-xl border border-line bg-panel shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-line px-3">
          <Search size={15} className="text-muted" />
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              else if (e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(items.length - 1, s + 1)));
              else if (e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(0, s - 1)));
              else if (e.key === "Enter") (e.preventDefault(), run(items[sel]));
            }}
            placeholder="Go to a page, project, task, memory or conversation…"
            className="h-12 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted/70"
            aria-label="Command palette"
          />
          <kbd className="rounded border border-line px-1.5 text-[10px] text-muted">Esc</kbd>
        </div>
        <div ref={listRef} className="max-h-[55vh] overflow-y-auto p-1.5">
          {items.length === 0 && <div className="p-6 text-center text-xs text-muted">Nothing matches "{q}".</div>}
          {items.map((c, i) => {
            const header = c.group !== lastGroup ? ((lastGroup = c.group), <div key={`g${c.group}`} className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-muted">{c.group}</div>) : null;
            const Icon = c.icon ?? Zap;
            return (
              <div key={c.id}>
                {header}
                <button
                  data-i={i}
                  onMouseMove={() => setSel(i)}
                  onClick={() => run(c)}
                  className={cn("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px]", i === sel ? "bg-hover text-fg" : "text-fg/90")}
                >
                  <Icon size={15} className={cn("shrink-0", i === sel ? "text-accent" : "text-muted")} />
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  {c.hint && <span className="shrink-0 text-[11px] text-muted">{c.hint}</span>}
                  {i === sel && <CornerDownLeft size={12} className="shrink-0 text-muted" />}
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex gap-3 border-t border-line px-3 py-1.5 text-[11px] text-muted">
          <span>↑↓ move</span><span>Enter open</span><span>Esc close</span>
          <span className="flex-1" />
          <span className="flex items-center gap-1"><FolderKanban size={11} /> {project?.name ?? "No project"}</span>
        </div>
      </div>
    </div>
  );
}
