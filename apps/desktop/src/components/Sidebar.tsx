// The side menu. "Customize" turns it into an editor: drag pages where you want them, make, rename,
// move and delete sections, and hide pages you don't use. It's saved with your settings.
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, ChevronsLeft, ChevronsRight, Eye, EyeOff, GripVertical, Plus, RotateCcw, Search, SlidersHorizontal, Trash2, type LucideIcon } from "lucide-react";
import type { Settings, SidebarSection } from "@brimtail/shared-types";
import logo from "../assets/logo.png";
import { DEFAULT_SECTIONS, movePage, moveSection, nudgePage, removeSection, sectionsOf } from "../lib/sidebar";
import { cn } from "./ui";

export interface NavPage { id: string; label: string; icon: LucideIcon }
interface Props {
  pages: readonly NavPage[];
  page: string;
  go: (id: string) => void;
  /** How many things on that page wait for you. */
  badge: (id: string) => { n: number; title: string };
  saved: Settings["sidebar"] | undefined;
  save: (v: Settings["sidebar"]) => void;
  collapsed: boolean;
  setCollapsed: (v: boolean) => void;
  editing: boolean;
  setEditing: (v: boolean) => void;
  onSearch: () => void;
  /** The page the tour points at: always shown, whatever is hidden or folded. */
  tour: string | null;
}

export function Sidebar(p: Props) {
  const [closed, setClosed] = useState<string[]>(() => JSON.parse(localStorage.getItem("brimtail.closedGroups") ?? "[]"));
  const toggle = (id: string) => {
    const next = closed.includes(id) ? closed.filter((x) => x !== id) : [...closed, id];
    setClosed(next);
    localStorage.setItem("brimtail.closedGroups", JSON.stringify(next));
  };
  const { collapsed, page } = p;
  const hidden = p.saved?.hidden ?? [];
  // A hidden page comes back while something on it waits for you, or while you're on it.
  const shown = (id: string) => !hidden.includes(id) || id === page || id === p.tour || p.badge(id).n > 0;

  return (
    <aside className={cn("flex shrink-0 flex-col border-r border-line bg-sidebar transition-[width] duration-150", collapsed ? "w-[52px]" : "w-[216px]")}>
      <div className="flex h-12 items-center gap-2 border-b border-line px-3">
        <img src={logo} alt="Brimtail Studio" className="h-7 w-7 shrink-0 object-contain" />
        {!collapsed && <span className="font-semibold tracking-tight">Brimtail Studio</span>}
      </div>
      {p.editing ? (
        <Editor {...p} hidden={hidden} />
      ) : (
        <>
          {!collapsed && (
            <button onClick={p.onSearch} className="mx-2 mt-2 flex h-8 items-center gap-2 rounded-md border border-line bg-panel px-2 text-xs text-muted hover:text-fg" title="Search everything (Ctrl+K)">
              <Search size={13} /> <span className="flex-1 text-left">Search…</span> <kbd className="rounded border border-line px-1 text-[10px]">Ctrl K</kbd>
            </button>
          )}
          <nav className="flex-1 overflow-y-auto p-2">
            {sectionsOf(p.saved).map((g) => {
              const items = g.pages.filter(shown);
              if (!items.length) return null;
              const shut = !collapsed && closed.includes(g.id) && !items.includes(page) && !(p.tour && items.includes(p.tour));
              return (
                <div key={g.id} className="mb-1.5">
                  {collapsed ? (
                    <div className="mx-2 my-1.5 border-t border-line first:hidden" />
                  ) : (
                    <button onClick={() => toggle(g.id)} className="flex h-6 w-full items-center gap-1 px-2 text-[10px] font-semibold uppercase tracking-wider text-muted/80 hover:text-fg">
                      {shut ? <ChevronRight size={11} className="shrink-0" /> : <ChevronDown size={11} className="shrink-0" />} <span className="truncate">{g.title}</span>
                    </button>
                  )}
                  {!shut && <div className="space-y-0.5">{items.map((id) => <Item key={id} {...p} n={p.pages.find((x) => x.id === id)!} />)}</div>}
                </div>
              );
            })}
          </nav>
          <div className={cn("flex border-t border-line text-muted", collapsed && "flex-col")}>
            {!collapsed && (
              <button onClick={() => p.setEditing(true)} className="flex h-10 flex-1 items-center gap-2 px-4 text-xs hover:text-fg" title="Move pages, make your own sections, hide what you don't use">
                <SlidersHorizontal size={13} /> Customize
              </button>
            )}
            <button onClick={() => p.setCollapsed(!collapsed)} className="flex h-10 items-center justify-center px-4 hover:text-fg" title={collapsed ? "Expand" : "Collapse"}>
              {collapsed ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}
            </button>
          </div>
        </>
      )}
    </aside>
  );
}

function Item({ n, page, go, badge, collapsed }: Props & { n: NavPage }) {
  const on = page === n.id, wait = badge(n.id);
  return (
    <button
      title={n.label}
      data-tour={n.id}
      onClick={() => go(n.id)}
      className={cn("relative flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-[13px]", on ? "bg-accent/15 text-fg dark:bg-hover" : "text-muted hover:bg-hover/60 hover:text-fg")}
    >
      {on && <span className="absolute left-0 top-1.5 h-5 w-0.5 rounded-full bg-accent" />}
      <n.icon size={16} className={cn("shrink-0", on && "text-accent")} />
      {!collapsed && <span className="truncate">{n.label}</span>}
      {wait.n > 0 && (
        <span title={wait.title} className={cn("rounded-full bg-accent px-1.5 text-[10px] font-semibold text-white", collapsed ? "absolute right-0.5 top-0.5" : "ml-auto")}>
          {wait.n}
        </span>
      )}
    </button>
  );
}

const small = "grid h-6 w-6 shrink-0 place-items-center rounded text-muted hover:bg-hover hover:text-fg disabled:pointer-events-none disabled:opacity-30";

function Editor({ pages, saved, save, setEditing, hidden }: Props & { hidden: string[] }) {
  const [list, setList] = useState<SidebarSection[]>(() => sectionsOf(saved));
  const [off, setOff] = useState(hidden);
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ section: string; before: string | null } | null>(null);
  const change = (next: SidebarSection[], nextOff = off) => {
    setList(next);
    setOff(nextOff);
    save({ sections: next, hidden: nextOff });
  };
  // Dragging with the mouse or a finger. It starts after a few pixels, so a click stays a click.
  const box = useRef<HTMLDivElement>(null);
  const now = useRef({ list, change });
  now.current = { list, change };
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const grab = (id: string, down: React.PointerEvent) => {
    if (down.button !== 0 || (down.target as HTMLElement).closest("button")) return;
    down.preventDefault();
    (down.currentTarget as HTMLElement).focus();
    let moving = false, spot: typeof over = null, y = down.clientY;
    const scroll = setInterval(() => {
      const el = box.current, r = el?.getBoundingClientRect();
      if (moving && el && r) el.scrollTop += y < r.top + 30 ? -12 : y > r.bottom - 30 ? 12 : 0;
    }, 30);
    const move = (e: PointerEvent) => {
      y = e.clientY;
      if (!moving && Math.hypot(e.clientX - down.clientX, y - down.clientY) < 5) return;
      if (!moving) setDrag(id);
      moving = true;
      const at = document.elementFromPoint(e.clientX, y);
      const section = at?.closest<HTMLElement>("[data-section]")?.dataset.section;
      const row = at?.closest<HTMLElement>("[data-page]");
      if (!section) spot = null;
      else if (row) {
        const r = row.getBoundingClientRect(), pages = now.current.list.find((s) => s.id === section)?.pages ?? [];
        spot = { section, before: y < r.top + r.height / 2 ? row.dataset.page! : pages[pages.indexOf(row.dataset.page!) + 1] ?? null };
      } else {
        // On its title: the top. Below its pages: the end.
        const s = now.current.list.find((x) => x.id === section);
        spot = { section, before: at?.closest("[data-title]") ? s?.pages[0] ?? null : null };
      }
      setOver(spot);
    };
    const end = (drop: boolean) => {
      stop.current?.();
      if (drop && moving && spot) now.current.change(movePage(now.current.list, id, spot.section, spot.before));
    };
    const up = () => end(true), cancel = () => end(false), key = (e: KeyboardEvent) => e.key === "Escape" && end(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key);
    stop.current = () => {
      stop.current = null;
      clearInterval(scroll);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key);
      setDrag(null);
      setOver(null);
    };
  };
  // Drawn over the edge between two pages, so nothing shifts while you drag.
  const line = <div className="pointer-events-none relative z-10 -my-px mx-1 h-0.5 rounded bg-accent" />;
  return (
    <>
      <p className="px-3 pt-2 text-[11px] leading-snug text-muted">Drag a page to move it. The eye hides it; you still find it with Ctrl+K.</p>
      <div ref={box} className={cn("flex-1 select-none overflow-y-auto p-2", drag && "cursor-grabbing")}>
        {list.map((g, i) => (
          <div
            key={g.id}
            data-section={g.id}
            className="mb-2 rounded-md border border-dashed border-line p-1"
          >
            <div className="flex items-center" data-title>
              <input
                key={g.title}
                aria-label="Section name"
                defaultValue={g.title}
                maxLength={40}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                onBlur={(e) => {
                  const title = e.target.value.trim();
                  if (!title) e.target.value = g.title;
                  else if (title !== g.title) change(list.map((x) => (x.id === g.id ? { ...x, title } : x)));
                }}
                className="h-6 min-w-0 flex-1 rounded bg-transparent px-1 text-[11px] font-semibold uppercase tracking-wider focus:bg-panel focus:outline-none"
              />
              <button className={small} title="Move this section up" disabled={i === 0} onClick={() => change(moveSection(list, g.id, -1))}><ArrowUp size={12} /></button>
              <button className={small} title="Move this section down" disabled={i === list.length - 1} onClick={() => change(moveSection(list, g.id, 1))}><ArrowDown size={12} /></button>
              <button className={small} title="Delete this section (its pages move to the one next to it)" disabled={list.length < 2} onClick={() => change(removeSection(list, g.id))}><Trash2 size={12} /></button>
            </div>
            {g.pages.map((id) => {
              const n = pages.find((x) => x.id === id)!;
              const isOff = off.includes(id);
              return (
                <div key={id}>
                  {drag && over?.section === g.id && over.before === id && line}
                  <div
                    data-page={id}
                    tabIndex={0}
                    aria-label={`${n.label}. Alt and an arrow key moves it.`}
                    onPointerDown={(e) => grab(id, e)}
                    onKeyDown={(e) => {
                      if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                      e.preventDefault();
                      change(nudgePage(list, id, e.key === "ArrowUp" ? -1 : 1));
                    }}
                    className={cn("flex h-7 touch-none items-center gap-1.5 rounded pl-0.5 text-xs hover:bg-hover/60", !drag && "cursor-grab", drag === id && "opacity-40", isOff && "text-muted/60")}
                  >
                    <GripVertical size={12} className="shrink-0 text-muted/60" />
                    <n.icon size={14} className="shrink-0" />
                    <span className={cn("min-w-0 flex-1 truncate", isOff && "line-through")}>{n.label}</span>
                    {id !== "settings" && (
                      <button className={small} title={isOff ? `Show ${n.label}` : `Hide ${n.label}`} onClick={() => change(list, isOff ? off.filter((x) => x !== id) : [...off, id])}>
                        {isOff ? <EyeOff size={12} /> : <Eye size={12} />}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            {drag && over?.section === g.id && over.before === null && line}
            {!g.pages.length && <p className="px-2 py-1.5 text-[11px] text-muted">Drag pages here</p>}
          </div>
        ))}
        <button className="flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-line text-xs text-muted hover:text-fg" onClick={() => change([...list, { id: `s_${Date.now().toString(36)}`, title: "New section", pages: [] }])}>
          <Plus size={13} /> Add a section
        </button>
      </div>
      <div className="flex border-t border-line p-1.5">
        <button
          className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md text-xs text-muted hover:bg-hover hover:text-fg"
          title="Back to the built-in menu"
          onClick={() => {
            setList(DEFAULT_SECTIONS);
            setOff([]);
            save({ sections: [], hidden: [] });
          }}
        >
          <RotateCcw size={12} /> Reset
        </button>
        <button className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md bg-accent text-xs font-medium text-white hover:brightness-110" onClick={() => setEditing(false)}><Check size={13} /> Done</button>
      </div>
    </>
  );
}
