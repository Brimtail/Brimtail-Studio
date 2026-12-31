// The side menu's layout: the built-in sections, and yours when you changed them (Settings.sidebar).
import type { Settings, SidebarSection } from "@brimtail/shared-types";

/** The built-in menu: the everyday pages first, setup last. Every page is in here once. */
export const DEFAULT_SECTIONS: SidebarSection[] = [
  { id: "Workspace", title: "Workspace", pages: ["overview", "live", "preview", "chat", "team", "tasks"] },
  { id: "Knowledge", title: "Knowledge", pages: ["memory", "graph", "canvas", "library", "artifacts", "playbooks"] },
  { id: "Agents", title: "Agents", pages: ["monitor", "usage", "analytics", "activity"] },
  { id: "Project", title: "Project", pages: ["projects", "health", "timemachine", "files", "terminal", "jobs"] },
  { id: "System", title: "System", pages: ["rules", "skills", "integrations", "settings"] },
];
const ALL = DEFAULT_SECTIONS.flatMap((s) => s.pages);

/** Your menu, made whole: pages that no longer exist are left out, and new ones get a place. */
export function sectionsOf(saved: Settings["sidebar"] | undefined): SidebarSection[] {
  if (!saved?.sections.length) return DEFAULT_SECTIONS;
  const out = saved.sections.map((s) => ({ ...s, pages: s.pages.filter((p) => ALL.includes(p)) }));
  const have = new Set(out.flatMap((s) => s.pages));
  for (const home of DEFAULT_SECTIONS)
    for (const p of home.pages) if (!have.has(p)) (out.find((s) => s.id === home.id) ?? out[out.length - 1]).pages.push(p);
  return out;
}

/** Puts a page in front of another one, or at the end of a section (before = null). */
export function movePage(list: SidebarSection[], page: string, to: string, before: string | null): SidebarSection[] {
  if (page === before || !list.some((s) => s.id === to)) return list;
  return list.map((s) => {
    const pages = s.pages.filter((p) => p !== page);
    if (s.id !== to) return { ...s, pages };
    const at = before ? pages.indexOf(before) : -1;
    pages.splice(at < 0 ? pages.length : at, 0, page);
    return { ...s, pages };
  });
}

/** One place up or down with the keyboard, on into the next section at the edges. */
export function nudgePage(list: SidebarSection[], page: string, dir: -1 | 1): SidebarSection[] {
  const i = list.findIndex((s) => s.pages.includes(page));
  if (i < 0) return list;
  const s = list[i], at = s.pages.indexOf(page);
  if (dir < 0) return at > 0 ? movePage(list, page, s.id, s.pages[at - 1]) : i > 0 ? movePage(list, page, list[i - 1].id, null) : list;
  if (at < s.pages.length - 1) return movePage(list, page, s.id, s.pages[at + 2] ?? null);
  return i < list.length - 1 ? movePage(list, page, list[i + 1].id, list[i + 1].pages[0] ?? null) : list;
}

export function moveSection(list: SidebarSection[], id: string, dir: -1 | 1): SidebarSection[] {
  const i = list.findIndex((s) => s.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Its pages go to the section above (or below for the first one). The last section stays. */
export function removeSection(list: SidebarSection[], id: string): SidebarSection[] {
  const i = list.findIndex((s) => s.id === id);
  if (i < 0 || list.length < 2) return list;
  const heir = list[i > 0 ? i - 1 : 1].id;
  return list.filter((s) => s.id !== id).map((s) => (s.id === heir ? { ...s, pages: i > 0 ? [...s.pages, ...list[i].pages] : [...list[i].pages, ...s.pages] } : s));
}
