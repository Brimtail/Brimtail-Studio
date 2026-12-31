// A small, safe Markdown renderer for chat messages: it builds React elements (never raw HTML), so
// nothing an agent writes can inject markup or scripts. Covers what agents actually send: headings,
// bold/italic, inline code, fenced code blocks, lists, quotes, rules, links, simple tables.
// Task ids (tsk_…) and memory ids (mem_…) become clickable.
import { Fragment, type ReactNode } from "react";

type RefClick = (kind: "task" | "memory" | "plan" | "artifact", id: string) => void;

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|((?<!\w)__[^_\n]+__(?!\w))|(\*[^*\n]+\*)|(\[[^\]\n]+\]\((?:https?:\/\/)[^)\s]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|\b((?:tsk|mem|pln|art)_[0-9a-f]{8,32})\b|((?<![\w@])@(?:codex|claude|user)\b)/g;

function inline(text: string, onRef?: RefClick, key = ""): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}-${i++}`;
    const [all, code, bold, bold2, ital, link, url, ref, mention] = m;
    if (code) out.push(<code key={k}>{code.slice(1, -1)}</code>);
    else if (bold || bold2) out.push(<strong key={k}>{inline(all.slice(2, -2), onRef, k)}</strong>);
    else if (ital) out.push(<em key={k}>{inline(all.slice(1, -1), onRef, k)}</em>);
    else if (link) {
      const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(link)!;
      out.push(<a key={k} href={mm[2]} target="_blank" rel="noreferrer noopener">{mm[1]}</a>);
    } else if (url) out.push(<a key={k} href={url} target="_blank" rel="noreferrer noopener">{url}</a>);
    else if (mention) {
      const who = mention.slice(1).toLowerCase();
      out.push(<span key={k} className={`rounded px-0.5 font-medium ${who === "claude" ? "bg-[var(--claude)]/15 text-[var(--claude)]" : who === "codex" ? "bg-[var(--codex)]/15 text-[var(--codex)]" : "bg-accent/15 text-accent"}`}>{mention}</span>);
    } else if (ref) {
      const kind = ref.startsWith("tsk_") ? "task" : ref.startsWith("mem_") ? "memory" : ref.startsWith("art_") ? "artifact" : "plan";
      out.push(
        onRef ? (
          <button key={k} type="button" className="rounded bg-accent/10 px-1 font-mono text-[0.85em] text-accent hover:bg-accent/20" onClick={() => onRef(kind, ref)} title={`Open this ${kind}`}>
            {ref}
          </button>
        ) : (
          <code key={k}>{ref}</code>
        ),
      );
    }
    last = at + all.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
interface List { ordered: boolean; start: number; items: { text: string; code: string[]; lists: List[] }[] }

/**
 * A list with everything that belongs to it: lists inside its items, wrapped lines, code blocks, and
 * blank lines between items (the numbering goes on, instead of starting at 1 again).
 */
function parseList(lines: string[], from: number): { list: List; next: number } {
  const first = LIST_ITEM.exec(lines[from])!;
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const list: List = { ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
  let i = from;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // A blank line ends the list unless what follows still belongs to it.
      let j = i;
      while (j < lines.length && !lines[j].trim()) j++;
      const m = j < lines.length ? LIST_ITEM.exec(lines[j]) : null;
      const goesOn = m ? m[1].length > indent || (m[1].length === indent && /\d/.test(m[2]) === ordered) : j < lines.length && /^\s*/.exec(lines[j])![0].length >= indent + 2;
      if (!goesOn) break;
      i = j;
      continue;
    }
    const m = LIST_ITEM.exec(line);
    const cur = list.items[list.items.length - 1];
    if (m && (m[1].length <= indent + 1 || !cur)) {
      if (m[1].length < indent || /\d/.test(m[2]) !== ordered) {
        // "1." followed by unindented "- " lines: agents mean those as points under the number.
        if (cur && ordered && m[1].length >= indent) {
          const sub = parseList(lines, i);
          cur.lists.push(sub.list);
          i = sub.next;
          continue;
        }
        break;
      }
      list.items.push({ text: m[3], code: [], lists: [] });
      i++;
    } else if (m) {
      const sub = parseList(lines, i);
      cur.lists.push(sub.list);
      i = sub.next;
    } else if (/^\s*/.exec(line)![0].length > indent) {
      if (/^\s*```/.test(line)) {
        const body: string[] = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
        i++;
        const pad = Math.min(...body.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length), 99);
        cur.code.push(body.map((l) => l.slice(pad)).join("\n"));
      } else {
        cur.text += ` ${line.trim()}`;
        i++;
      }
    } else break;
  }
  return { list, next: i };
}

function ListView({ list, onRef }: { list: List; onRef?: RefClick }) {
  const items = list.items.map((it, j) => (
    <li key={j}>
      {inline(it.text, onRef)}
      {it.code.map((c, k) => <pre key={`c${k}`}><code>{c}</code></pre>)}
      {it.lists.map((l, k) => <ListView key={k} list={l} onRef={onRef} />)}
    </li>
  ));
  return list.ordered ? <ol start={list.start}>{items}</ol> : <ul>{items}</ul>;
}

export function Markdown({ text, onRef, className }: { text: string; onRef?: RefClick; className?: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let n = 0;
  const key = () => `b${n++}`;
  while (i < lines.length) {
    const line = lines[i];
    // Fenced code block.
    const fence = /^\s*```(\w*)\s*$/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push(<pre key={key()}><code>{body.join("\n")}</code></pre>);
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const Tag = (`h${h[1].length}` as "h1");
      blocks.push(<Tag key={key()}>{inline(h[2], onRef)}</Tag>);
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      blocks.push(<hr key={key()} />);
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push(<blockquote key={key()}>{inline(q.join(" "), onRef)}</blockquote>);
      continue;
    }
    // Simple pipe table: a header row followed by a |---| separator.
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      blocks.push(
        <table key={key()}>
          <thead><tr>{head.map((c, j) => <th key={j}>{inline(c, onRef)}</th>)}</tr></thead>
          <tbody>{rows.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j}>{inline(c, onRef)}</td>)}</tr>)}</tbody>
        </table>,
      );
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const { list, next } = parseList(lines, i);
      blocks.push(<ListView key={key()} list={list} onRef={onRef} />);
      i = next;
      continue;
    }
    // Paragraph: consecutive plain lines, keeping line breaks.
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,4}\s|>|[-*+]\s|\d+[.)]\s|\|)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]);
    blocks.push(<p key={key()}>{para.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{inline(l, onRef, `p${j}`)}</Fragment>)}</p>);
  }
  return <div className={`md ${className ?? ""}`}>{blocks}</div>;
}
