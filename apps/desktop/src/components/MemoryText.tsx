// A memory's text, readable: [[links]] you can click (with a hover preview), headings with an outline,
// and a [[ autocomplete for the editor.
import { useMemo, useRef, useState, type ReactNode } from "react";
import type { Memory } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { useApp } from "../lib/hooks";
import { Textarea, cn } from "./ui";

const WIKI = /\[\[([^[\]|]{1,300})(?:\|([^[\]]{0,300}))?\]\]/g;
const HEADING = /^(#{1,6})\s+(.+)$/;
const slug = (t: string, i: number) => `h-${i}-${t.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`;

/** Headings in the text, for the outline. */
export function headingsOf(text: string) {
  return text
    .split(/\r?\n/)
    .map((line, i) => ({ m: HEADING.exec(line), i }))
    .filter((x) => x.m)
    .map((x) => ({ level: x.m![1].length, text: x.m![2].trim(), id: slug(x.m![2], x.i) }));
}

type Linked = Pick<Memory, "id" | "title" | "content" | "locked">;

function Preview({ m }: { m: Linked }) {
  return (
    <span className="absolute left-0 top-full z-30 mt-1 block w-80 rounded-md border border-line bg-panel p-2.5 text-left text-xs shadow-xl">
      <span className="mb-1 block font-semibold text-fg">{m.title}</span>
      <span className="line-clamp-6 block whitespace-pre-wrap text-muted">{m.locked ? "Locked note." : m.content.slice(0, 600)}</span>
    </span>
  );
}

/** A [[link]]: click opens the memory; hover shows a preview. Unknown targets are marked. */
function WikiLink({ target, shown, find, onOpen }: { target: string; shown: string; find: (t: string) => Linked | undefined; onOpen: (id: string) => void }) {
  const [hover, setHover] = useState(false);
  const m = find(target);
  if (!m)
    return (
      <span className="border-b border-dashed border-red-400/70 text-red-300" title={`No memory called "${target}" yet`}>
        {shown}
      </span>
    );
  return (
    <span className="relative inline-block" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <button className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent" onClick={() => onOpen(m.id)}>
        {shown}
      </button>
      {hover && <Preview m={m} />}
    </span>
  );
}

function renderLine(line: string, find: (t: string) => Linked | undefined, onOpen: (id: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of line.matchAll(WIKI)) {
    if (m.index! > last) out.push(line.slice(last, m.index));
    const target = m[1].trim();
    out.push(<WikiLink key={m.index} target={target} shown={(m[2] ?? m[1]).trim()} find={find} onOpen={onOpen} />);
    last = m.index! + m[0].length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

/**
 * The text with clickable [[links]] and headings (anchors for the outline). `linked` are the memories
 * this one is connected to (with their text), used to resolve links and show previews.
 */
export function MemoryText({ text, linked, onOpen }: { text: string; linked: Linked[]; onOpen: (id: string) => void }) {
  const find = useMemo(() => {
    const byTitle = new Map(linked.map((m) => [m.title.trim().toLowerCase(), m]));
    const byId = new Map(linked.map((m) => [m.id, m]));
    return (t: string) => byId.get(t) ?? byTitle.get(t.trim().toLowerCase());
  }, [linked]);
  const lines = text.split(/\r?\n/);
  return (
    <div className="rounded-md border border-line bg-panel p-3.5 text-[13px] leading-relaxed">
      {lines.map((line, i) => {
        const h = HEADING.exec(line);
        if (h) {
          const size = h[1].length <= 1 ? "text-base" : h[1].length === 2 ? "text-[14px]" : "text-[13px]";
          return (
            <div key={i} id={slug(h[2], i)} className={cn("mt-2 font-semibold first:mt-0", size)}>
              {renderLine(h[2], find, onOpen)}
            </div>
          );
        }
        return (
          <div key={i} className="min-h-[1.2em] whitespace-pre-wrap break-words">
            {renderLine(line, find, onOpen)}
          </div>
        );
      })}
    </div>
  );
}

/** Clickable table of contents for long notes (shown when there are at least 3 headings). */
export function Outline({ text }: { text: string }) {
  const hs = headingsOf(text);
  if (hs.length < 3) return null;
  return (
    <nav className="rounded-md border border-line p-2 text-xs">
      <div className="mb-1 font-semibold text-muted">Outline</div>
      {hs.map((h) => (
        <button
          key={h.id}
          className="block w-full truncate rounded px-1 py-0.5 text-left hover:bg-hover"
          style={{ paddingLeft: `${(h.level - 1) * 12 + 4}px` }}
          onClick={() => document.getElementById(h.id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
        >
          {h.text}
        </button>
      ))}
    </nav>
  );
}

/** The editor, with [[ autocomplete: type [[ and a few letters, pick a title to insert the link. */
export function LinkingEditor({ value, onChange, className }: { value: string; onChange: (v: string) => void; className?: string }) {
  const { project } = useApp();
  const box = useRef<HTMLTextAreaElement>(null);
  const [sug, setSug] = useState<{ q: string; items: { id: string; title: string }[] } | null>(null);
  const update = async (v: string) => {
    onChange(v);
    const caret = box.current?.selectionStart ?? v.length;
    const open = /\[\[([^[\]|]{0,60})$/.exec(v.slice(0, caret));
    if (!open || !project) return setSug(null);
    const items = await rpc<{ id: string; title: string }[]>("memories.titles", { project_id: project.id, text: open[1] }).catch(() => []);
    setSug(items.length ? { q: open[1], items } : null);
  };
  const pick = (title: string) => {
    const el = box.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret).replace(/\[\[([^[\]|]{0,60})$/, `[[${title}]]`);
    const next = before + value.slice(caret).replace(/^[^[\]\s]*\]\]/, "");
    onChange(next);
    setSug(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(before.length, before.length);
    });
  };
  return (
    <div className="relative">
      <Textarea ref={box} className={className} value={value} onChange={(e) => void update(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setSug(null)} />
      {sug && (
        <div className="absolute left-2 top-2 z-30 w-72 rounded-md border border-line bg-panel py-1 text-xs shadow-xl">
          <div className="px-2 pb-1 text-[10.5px] text-muted">Link to a memory</div>
          {sug.items.map((x) => (
            <button key={x.id} className="block w-full truncate px-2 py-1 text-left hover:bg-hover" onMouseDown={(e) => { e.preventDefault(); pick(x.title); }}>
              {x.title}
            </button>
          ))}
        </div>
      )}
      <p className="mt-1 text-[10.5px] text-muted">Tip: type [[ to link another memory. Headings start with #.</p>
    </div>
  );
}
