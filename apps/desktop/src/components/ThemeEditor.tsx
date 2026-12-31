// Theme editor: your own colours for the dark and the light theme, with presets, a live preview (the
// whole app changes as you pick) and a readability check. Stored in Settings (theme_custom).
import { useState } from "react";
import { RotateCcw } from "lucide-react";
import type { Settings } from "@brimtail/shared-types";
import { Button, Tabs, cn } from "./ui";

/** The colours you can change (the accent has its own picker above). */
export const THEME_VARS: { key: string; label: string }[] = [
  { key: "--bg", label: "Background" },
  { key: "--sidebar", label: "Sidebar" },
  { key: "--panel", label: "Cards" },
  { key: "--panel-2", label: "Inputs and inner boxes" },
  { key: "--hover", label: "Hover and selection" },
  { key: "--border", label: "Borders" },
  { key: "--text", label: "Text" },
  { key: "--muted", label: "Secondary text" },
  { key: "--codex", label: "Codex colour" },
  { key: "--claude", label: "Claude colour" },
  { key: "--success", label: "Success" },
];

const BUILT_IN: Record<"dark" | "light", Record<string, string>> = {
  dark: { "--bg": "#101012", "--sidebar": "#151518", "--panel": "#1b1b20", "--panel-2": "#212127", "--hover": "#27272e", "--border": "#2b2b32", "--text": "#f1f1f4", "--muted": "#92929f", "--codex": "#60a5fa", "--claude": "#e89a59", "--success": "#34d399" },
  light: { "--bg": "#f7f7f8", "--sidebar": "#f0f0f3", "--panel": "#ffffff", "--panel-2": "#f0f0f2", "--hover": "#e9e9ec", "--border": "#e2e2e6", "--text": "#1b1b1f", "--muted": "#6b6b76", "--codex": "#3b82f6", "--claude": "#d9793a", "--success": "#10b981" },
};

const PRESETS: Record<"dark" | "light", { name: string; colors: Record<string, string> }[]> = {
  dark: [
    { name: "Default", colors: {} },
    { name: "Midnight blue", colors: { "--bg": "#0b1020", "--sidebar": "#0e1428", "--panel": "#131a33", "--panel-2": "#18213f", "--hover": "#1f2a4d", "--border": "#25305a", "--muted": "#8f9bc0" } },
    { name: "Pure black", colors: { "--bg": "#000000", "--sidebar": "#050505", "--panel": "#0d0d0d", "--panel-2": "#141414", "--hover": "#1c1c1c", "--border": "#222222" } },
    { name: "Forest", colors: { "--bg": "#0c1410", "--sidebar": "#0f1913", "--panel": "#14211a", "--panel-2": "#1a2a21", "--hover": "#20352a", "--border": "#263d31", "--muted": "#8fae9c" } },
  ],
  light: [
    { name: "Default", colors: {} },
    { name: "Warm paper", colors: { "--bg": "#f6f1e7", "--sidebar": "#efe8da", "--panel": "#fffdf8", "--panel-2": "#f3ecdf", "--hover": "#e9e0cf", "--border": "#e0d5c1", "--text": "#2b2418", "--muted": "#7a6d58" } },
    { name: "Cool grey", colors: { "--bg": "#eef1f5", "--sidebar": "#e6eaf0", "--panel": "#ffffff", "--panel-2": "#eef1f5", "--hover": "#e1e6ee", "--border": "#d6dce6", "--text": "#121826", "--muted": "#5f6b80" } },
  ],
};

/** Applies the custom colours for the active theme (and clears any you didn't set). */
export function applyThemeColors(s: Settings) {
  const custom = s.theme_custom?.[s.theme] ?? {};
  const root = document.documentElement.style;
  for (const v of THEME_VARS) {
    const c = custom[v.key];
    if (c && /^#[0-9a-fA-F]{3,8}$/.test(c)) root.setProperty(v.key, c);
    else root.removeProperty(v.key);
  }
}

function luminance(hex: string) {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((x) => x + x).join("");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

export function ThemeEditor({ s, update }: { s: Settings; update: (patch: Partial<Settings>) => void }) {
  const [which, setWhich] = useState<"dark" | "light">(s.theme);
  const custom = s.theme_custom?.[which] ?? {};
  const value = (k: string) => custom[k] ?? BUILT_IN[which][k];
  const set = (colors: Record<string, string>) => update({ theme_custom: { ...(s.theme_custom ?? { dark: {}, light: {} }), [which]: colors } });
  const pairs: [string, string, string, number][] = [
    ["Text on the background", "--text", "--bg", 4.5],
    ["Text on cards", "--text", "--panel", 4.5],
    ["Secondary text on cards", "--muted", "--panel", 3],
  ];
  const problems = pairs.map(([name, f, b, min]) => ({ name, ratio: contrast(value(f), value(b)), min })).filter((p) => p.ratio < p.min);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={which} onChange={setWhich} items={[{ value: "dark", label: "Dark theme" }, { value: "light", label: "Light theme" }]} />
        {which !== s.theme && <span className="text-[11px] text-muted">Switch the theme above to see these colours live.</span>}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" onClick={() => set({})} title="Back to the built-in colours"><RotateCcw size={12} /> Reset</Button>
      </div>
      <div className="flex flex-wrap gap-2">
        {PRESETS[which].map((p) => {
          const colors = { ...BUILT_IN[which], ...p.colors };
          const active = JSON.stringify(p.colors) === JSON.stringify(custom);
          return (
            <button key={p.name} onClick={() => set(p.colors)} className={cn("flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs", active ? "border-accent" : "border-line hover:border-accent/50")}>
              <span className="flex overflow-hidden rounded">
                {["--bg", "--panel", "--text", "--codex", "--claude"].map((k) => <span key={k} className="h-4 w-3" style={{ background: colors[k] }} />)}
              </span>
              {p.name}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-1.5">
        {THEME_VARS.map((v) => (
          <label key={v.key} className="flex items-center gap-2 text-xs">
            <input type="color" value={value(v.key).slice(0, 7)} onChange={(e) => set({ ...custom, [v.key]: e.target.value })} className="h-6 w-8 cursor-pointer rounded border border-line bg-transparent" />
            <span className="flex-1">{v.label}</span>
            {custom[v.key] && (
              <button className="text-muted hover:text-fg" title="Use the built-in colour" onClick={() => { const n = { ...custom }; delete n[v.key]; set(n); }}>
                <RotateCcw size={11} />
              </button>
            )}
          </label>
        ))}
      </div>
      {problems.length > 0 ? (
        <p className="rounded-md bg-yellow-500/10 px-2 py-1.5 text-[11px] text-yellow-500">
          Hard to read: {problems.map((p) => `${p.name.toLowerCase()} (${p.ratio.toFixed(1)}:1, aim for ${p.min}:1)`).join("; ")}.
        </p>
      ) : (
        <p className="text-[11px] text-muted">Text contrast looks fine.</p>
      )}
    </div>
  );
}
