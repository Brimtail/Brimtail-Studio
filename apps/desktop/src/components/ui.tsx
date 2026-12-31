// Small shadcn-style component set (hand-written, no CLI needed).
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { X } from "lucide-react";
import { useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";

export const cn = (...c: ClassValue[]) => twMerge(clsx(c));

type BtnVariant = "default" | "primary" | "ghost" | "danger" | "outline";
export function Button({ variant = "default", size = "md", className, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: "sm" | "md" | "icon" }) {
  return (
    <button
      {...p}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:opacity-50 disabled:pointer-events-none select-none whitespace-nowrap",
        size === "sm" && "h-7 px-2.5 text-xs",
        size === "md" && "h-8 px-3 text-[13px]",
        size === "icon" && "h-7 w-7",
        variant === "default" && "bg-panel-2 border border-line hover:bg-hover",
        variant === "primary" && "bg-accent text-white hover:brightness-110",
        variant === "ghost" && "hover:bg-hover text-muted hover:text-fg",
        variant === "outline" && "border border-line hover:bg-hover",
        variant === "danger" && "bg-red-600/90 text-white hover:bg-red-600",
        className,
      )}
    />
  );
}

const field = "w-full rounded-md border border-line bg-panel-2 px-2.5 text-[13px] placeholder:text-muted/70 focus:outline-none focus:border-accent";
export const Input = ({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cn(field, "h-8", className)} />;
export const Textarea = ({ className, ref, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) => <textarea ref={ref} {...p} className={cn(field, "py-2 min-h-20 resize-y", className)} />;
export const Select = ({ className, children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...p} className={cn(field, "h-8 pr-6", className)}>
    {children}
  </select>
);

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-muted/80">{hint}</span>}
    </label>
  );
}

export function Card({ className, children, title, action }: { className?: string; children: ReactNode; title?: ReactNode; action?: ReactNode }) {
  return (
    <section className={cn("rounded-xl border border-line bg-panel", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between border-b border-line px-3.5 h-10">
          <h3 className="text-[13px] font-semibold">{title}</h3>
          {action}
        </header>
      )}
      <div className="p-3.5">{children}</div>
    </section>
  );
}

const TONES: Record<string, string> = {
  gray: "bg-zinc-500/15 text-zinc-400",
  purple: "bg-violet-500/15 text-violet-400",
  blue: "bg-blue-500/15 text-blue-400",
  orange: "bg-orange-500/15 text-orange-400",
  green: "bg-emerald-500/15 text-emerald-400",
  red: "bg-red-500/15 text-red-400",
  yellow: "bg-yellow-500/15 text-yellow-500",
  pink: "bg-pink-500/15 text-pink-400",
  codex: "bg-[color-mix(in_srgb,var(--codex)_16%,transparent)] text-[var(--codex)]",
  claude: "bg-[color-mix(in_srgb,var(--claude)_16%,transparent)] text-[var(--claude)]",
};
export function Badge({ tone = "gray", children, className }: { tone?: keyof typeof TONES | string; children: ReactNode; className?: string }) {
  return <span className={cn("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap", TONES[tone] ?? TONES.gray, className)}>{children}</span>;
}

export const agentTone = (a?: string | null) => (a === "codex" ? "codex" : a === "claude" ? "claude" : a === "user" ? "purple" : a?.startsWith("Codex-Worker") ? "codex" : a?.startsWith("Claude-Worker") ? "claude" : "gray");
export const statusTone = (s: string) =>
  ({
    completed: "green", approved: "green", accepted: "green", confirmed: "green", available: "green", ok: "green", authorized: "green",
    in_progress: "blue", working: "blue", testing: "blue", reviewing: "blue", planning: "blue", under_review: "purple",
    blocked: "red", failed: "red", revoked: "red", limit_reached: "red", usage_limit_reached: "red", rejected: "red", conflicting: "red", unavailable: "red",
    pending: "yellow", pending_review: "yellow", assigned: "yellow", waiting_for_approval: "yellow", approaching_usage_limit: "yellow", prepare_handoff: "yellow", stop_new_tasks: "orange", info: "yellow", limited: "orange", assumption: "yellow", unverified: "yellow",
  })[s] ?? "gray";

export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[10vh]" onMouseDown={onClose}>
      <div className={cn("fade-in w-full rounded-lg border border-line bg-panel shadow-2xl", wide ? "max-w-3xl" : "max-w-lg")} onMouseDown={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b border-line px-4 h-11">
          <h2 className="font-semibold">{title}</h2>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close">
            <X size={15} />
          </Button>
        </header>
        <div className="max-h-[65vh] overflow-auto p-4 space-y-3">{children}</div>
        {footer && <footer className="flex justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

// ---- Questions and notes in Brimtail's own window style (never the browser's grey pop-up) ----
type Ask = { text: string; kind: "confirm" | "text" | "note"; title?: string; yes?: string; done: (v: any) => void };
let showAsk: ((a: Ask) => void) | null = null;
const put = <T,>(a: Omit<Ask, "done">, fallback: T) => new Promise<T>((done) => (showAsk ? showAsk({ ...a, done }) : done(fallback)));
/** "Are you sure?": true when you press the main button (`yes` is what it says). */
export const ask = (text: string, yes?: string) => put<boolean>({ text, kind: "confirm", yes }, false);
/** Asks for a short text; null when you cancel. */
export const askText = (text: string) => put<string | null>({ text, kind: "text" }, null);
/** Something to read, with an OK button. */
export const note = (text: string, title?: string) => put<boolean>({ text, kind: "note", title }, true);

/** Drawn once, in App. */
export function Dialogs() {
  const [list, setList] = useState<Ask[]>([]);
  const [value, setValue] = useState("");
  useEffect(() => {
    showAsk = (a) => setList((l) => [...l, a]);
    return () => void (showAsk = null);
  }, []);
  const cur = list[0];
  useEffect(() => setValue(""), [cur]);
  if (!cur) return null;
  const close = (ok: boolean) => {
    cur.done(cur.kind === "text" ? (ok ? value : null) : ok);
    setList((l) => l.slice(1));
  };
  const danger = /delete|remove|force|override|lost/i.test(cur.text);
  // "Delete X? This can't be undone.": the question is the title, the rest explains it.
  const cut = cur.kind === "confirm" ? cur.text.indexOf("? ") : -1;
  const short = cur.kind === "confirm" && (cut > 0 ? cut : cur.text.length) < 60;
  const title = cur.title ?? (short ? (cut > 0 ? cur.text.slice(0, cut + 1) : cur.text) : cur.kind === "note" ? "Done" : cur.kind === "text" ? "Name" : "Are you sure?");
  const body = short ? (cut > 0 ? cur.text.slice(cut + 2) : "") : cur.text;
  return (
    <Modal
      open
      onClose={() => close(false)}
      title={title}
      footer={
        <>
          {cur.kind !== "note" && <Button variant="ghost" onClick={() => close(false)}>Cancel</Button>}
          <Button autoFocus={cur.kind !== "text"} variant={danger ? "danger" : "primary"} disabled={cur.kind === "text" && !value.trim()} onClick={() => close(true)}>
            {cur.yes ?? (cur.kind === "confirm" ? (/^(\S+)/.exec(cur.text)?.[1].match(/^(Delete|Remove|Cancel|Allow|Override|Install)/)?.[0].replace("Cancel", "Yes, cancel it") ?? "Yes") : "OK")}
          </Button>
        </>
      }
    >
      {body && <p className="whitespace-pre-wrap text-sm">{body}</p>}
      {cur.kind === "text" && <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && value.trim() && close(true)} />}
    </Modal>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-12 text-center text-muted">
      {icon && <div className="opacity-60">{icon}</div>}
      <p className="font-medium text-fg/80">{title}</p>
      {children && <div className="max-w-sm text-xs">{children}</div>}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[] }) {
  return (
    <div className="inline-flex rounded-md border border-line bg-panel-2 p-0.5">
      {items.map((i) => (
        <button key={i.value} onClick={() => onChange(i.value)} className={cn("rounded px-2.5 h-6 text-xs font-medium whitespace-nowrap transition-colors", value === i.value ? "bg-panel text-fg shadow-sm" : "text-muted hover:text-fg")}>
          {i.label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode }) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 select-none">
      <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} className={cn("relative h-4.5 w-8 rounded-full transition-colors", checked ? "bg-accent" : "bg-hover border border-line")}>
        <span className={cn("absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-all", checked ? "left-4" : "left-0.5")} />
      </button>
      {label && <span className="text-[13px]">{label}</span>}
    </label>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex items-end justify-between gap-4 border-b border-line px-6 py-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function NoProject() {
  return <Empty title="No project selected">Create a project in Projects to get started. Every project has its own isolated memory, tasks, sessions and graph.</Empty>;
}

export function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: string }) {
  return (
    <div className="rounded-xl border border-line bg-panel px-4 py-3">
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
      <div className={cn("mt-1 text-xl font-semibold tabular-nums", tone)}>{value}</div>
    </div>
  );
}
