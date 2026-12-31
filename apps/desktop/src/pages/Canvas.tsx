// Canvas: free-form boards of memory cards, notes and images, linked with arrows. Drag a card by
// its top bar, resize it from the corner, drag the empty board to pan, scroll to zoom.
import { useEffect, useMemo, useRef, useState } from "react";
import { Brain, ExternalLink, FileText, Image as ImageIcon, Link2, Minus, Plus, StickyNote, Trash2, X } from "lucide-react";
import type { Memory } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { Markdown } from "../components/Markdown";
import { Button, Empty, Input, Modal, NoProject, cn, ask } from "../components/ui";

interface Card { id: string; kind: "memory" | "note" | "artifact"; ref?: string; text?: string; x: number; y: number; w: number; h: number; color?: string }
interface Link { id: string; from: string; to: string; label?: string }
interface Data { cards: Card[]; links: Link[] }
interface Board { id: string; title: string; data: Data; updated_at: string }

const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}`;
const COLORS: Record<string, string> = { codex: "var(--codex)", claude: "var(--claude)" };

export default function CanvasPage() {
  const { project } = useApp();
  const act = useAction();
  const boards = useRpc<{ id: string; title: string; cards: number; links: number; updated_at: string }[]>(project ? "canvas.list" : null, { project_id: project?.id }, ["canvas"]);
  const [open, setOpen] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  useEffect(() => {
    if (!boards.data) return;
    // First visit, or the open board was deleted (here or elsewhere): show the newest one.
    if (!open || !boards.data.some((b) => b.id === open)) setOpen(boards.data[0]?.id ?? null);
  }, [boards.data, open]);
  if (!project) return <NoProject />;
  return (
    <div className="flex h-full">
      <div className="w-56 shrink-0 overflow-auto border-r border-line">
        <div className="flex items-center justify-between px-3 py-2.5">
          <span className="text-xs font-semibold">Boards</span>
          <Button size="sm" variant="ghost" onClick={() => setNaming(true)}><Plus size={13} /> New</Button>
        </div>
        {(boards.data ?? []).map((b) => (
          <button key={b.id} onClick={() => setOpen(b.id)} className={cn("block w-full border-b border-line px-3 py-2 text-left text-xs", open === b.id ? "bg-hover" : "hover:bg-hover/50")}>
            <div className="truncate font-medium">{b.title}</div>
            <div className="text-[11px] text-muted">{b.cards} cards · {fmtTime(b.updated_at)}</div>
          </button>
        ))}
      </div>
      <div className="min-w-0 flex-1">
        {open ? (
          <BoardView key={open} id={open} onDeleted={() => { setOpen(null); boards.reload(); }} />
        ) : (
          <Empty title="No boards yet">Make a board to lay out memories, notes and images, and connect them with arrows. The agents can read boards and add notes to them.</Empty>
        )}
      </div>
      <Modal open={naming} onClose={() => setNaming(false)} title="New board">
        <Input autoFocus placeholder="Combat ideas" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && name.trim() && document.getElementById("canvas-create")?.click()} />
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setNaming(false)}>Cancel</Button>
          <Button
            id="canvas-create"
            variant="primary"
            disabled={!name.trim()}
            onClick={async () => {
              const b = await act(() => rpc<Board>("canvas.create", { project_id: project.id, title: name.trim() }));
              if (b) {
                setNaming(false);
                setName("");
                boards.reload();
                setOpen(b.id);
              }
            }}
          >
            Create
          </Button>
        </div>
      </Modal>
    </div>
  );
}

type Drag = { kind: "move" | "resize"; id: string; sx: number; sy: number; ox: number; oy: number; ow: number; oh: number } | { kind: "pan"; sx: number; sy: number; ox: number; oy: number };

function BoardView({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const { project, go, toast } = useApp();
  const act = useAction();
  const board = useRpc<Board>("canvas.get", { project_id: project!.id, id }, ["canvas"]);
  const mems = useRpc<Memory[]>("memories.list", { project_id: project!.id }, ["memories"]);
  const memById = useMemo(() => new Map((mems.data ?? []).map((m) => [m.id, m])), [mems.data]);
  const [data, setData] = useState<Data | null>(null);
  const [title, setTitle] = useState("");
  const [pan, setPan] = useState({ x: 40, y: 40 });
  const [zoom, setZoom] = useState(1);
  const [sel, setSel] = useState<{ type: "card" | "link"; id: string } | null>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [picking, setPicking] = useState<"memory" | "artifact" | null>(null);
  const drag = useRef<Drag | null>(null);
  const dirty = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Take the server copy unless we have unsaved edits (an agent may add a card meanwhile).
  useEffect(() => {
    if (board.data && !dirty.current) {
      setData(board.data.data);
      setTitle(board.data.title);
    }
  }, [board.data]);

  const change = (next: Data) => {
    setData(next);
    dirty.current = true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      try {
        await rpc("canvas.save", { project_id: project!.id, id, data: next });
        dirty.current = false;
      } catch (e: any) {
        toast(e.message ?? String(e), "error");
      }
    }, 600);
  };
  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  if (!data) return null;
  const center = () => ({ x: (-pan.x + 300) / zoom, y: (-pan.y + 200) / zoom });
  const addCard = (c: Omit<Card, "id" | "x" | "y" | "w" | "h"> & Partial<Card>) => {
    const p = center();
    const w = c.kind === "artifact" ? 260 : 220;
    const h = c.kind === "artifact" ? 200 : 120;
    // Next to what's already there instead of on top of it.
    const hits = (x: number, y: number) => data.cards.some((k) => x < k.x + k.w + 20 && x + w + 20 > k.x && y < k.y + k.h + 20 && y + h + 20 > k.y);
    let x = Math.round(p.x);
    let y = Math.round(p.y);
    for (let i = 0; i < 200 && hits(x, y); i++) {
      x += w + 30;
      if (i % 4 === 3) (x = Math.round(p.x)), (y += h + 30);
    }
    const card: Card = { id: uid("card"), x, y, w, h, ...c } as Card;
    change({ ...data, cards: [...data.cards, card] });
    setSel({ type: "card", id: card.id });
  };
  const removeSelected = () => {
    if (!sel) return;
    if (sel.type === "card") change({ cards: data.cards.filter((c) => c.id !== sel.id), links: data.links.filter((l) => l.from !== sel.id && l.to !== sel.id) });
    else change({ ...data, links: data.links.filter((l) => l.id !== sel.id) });
    setSel(null);
  };
  const clickCard = (cid: string) => {
    if (connectFrom && connectFrom !== cid) {
      if (!data.links.some((l) => l.from === connectFrom && l.to === cid)) change({ ...data, links: [...data.links, { id: uid("lnk"), from: connectFrom, to: cid }] });
      setConnectFrom(null);
      return;
    }
    setSel({ type: "card", id: cid });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = (e.clientX - d.sx) / (d.kind === "pan" ? 1 : zoom);
    const dy = (e.clientY - d.sy) / (d.kind === "pan" ? 1 : zoom);
    if (d.kind === "pan") return setPan({ x: d.ox + dx, y: d.oy + dy });
    setData((cur) =>
      cur && {
        ...cur,
        cards: cur.cards.map((c) =>
          c.id !== d.id ? c : d.kind === "move" ? { ...c, x: Math.round(d.ox + dx), y: Math.round(d.oy + dy) } : { ...c, w: Math.max(80, Math.round(d.ow + dx)), h: Math.max(40, Math.round(d.oh + dy)) },
        ),
      },
    );
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d && d.kind !== "pan" && data) change(data);
  };
  const byId = new Map(data.cards.map((c) => [c.id, c]));
  const selCard = sel?.type === "card" ? byId.get(sel.id) : null;
  const selLink = sel?.type === "link" ? data.links.find((l) => l.id === sel.id) : null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <Input
          className="w-56"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title.trim() && title !== board.data?.title && act(() => rpc("canvas.save", { project_id: project!.id, id, title }))}
        />
        <Button size="sm" variant="ghost" onClick={() => addCard({ kind: "note", text: "New note" })}><StickyNote size={13} /> Note</Button>
        <Button size="sm" variant="ghost" onClick={() => setPicking("memory")}><Brain size={13} /> Memory</Button>
        <Button size="sm" variant="ghost" onClick={() => setPicking("artifact")}><ImageIcon size={13} /> Image</Button>
        <Button size="sm" variant={connectFrom ? "primary" : "ghost"} disabled={!selCard && !connectFrom} onClick={() => setConnectFrom(connectFrom ? null : selCard!.id)} title="Select a card, press Connect, then click the card to link it to">
          <Link2 size={13} /> {connectFrom ? "Click the target card…" : "Connect"}
        </Button>
        {selLink && (
          <Input className="w-44" placeholder="Arrow label" value={selLink.label ?? ""} onChange={(e) => change({ ...data, links: data.links.map((l) => (l.id === selLink.id ? { ...l, label: e.target.value } : l)) })} />
        )}
        <Button size="sm" variant="ghost" disabled={!sel} onClick={removeSelected} title="Remove the selected card or arrow from this board (the memory itself stays)"><X size={13} /> Remove</Button>
        <div className="flex-1" />
        <Button size="icon" variant="ghost" onClick={() => setZoom((z) => Math.max(0.3, +(z - 0.1).toFixed(2)))}><Minus size={13} /></Button>
        <span className="w-10 text-center text-xs text-muted">{Math.round(zoom * 100)}%</span>
        <Button size="icon" variant="ghost" onClick={() => setZoom((z) => Math.min(2, +(z + 0.1).toFixed(2)))}><Plus size={13} /></Button>
        <Button size="icon" variant="ghost" className="text-red-400" title="Delete this board" onClick={async () => (await ask(`Delete the board "${title}"? The memories and images on it stay.`)) && act(() => rpc("canvas.delete", { project_id: project!.id, id }), "Board deleted").then(onDeleted)}>
          <Trash2 size={13} />
        </Button>
      </div>
      <div
        className="relative min-h-0 flex-1 cursor-grab overflow-hidden bg-[radial-gradient(circle,var(--line)_1px,transparent_1px)] [background-size:24px_24px]"
        onPointerDown={(e) => {
          if (e.target !== e.currentTarget) return;
          setSel(null);
          drag.current = { kind: "pan", sx: e.clientX, sy: e.clientY, ox: pan.x, oy: pan.y };
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onWheel={(e) => setZoom((z) => Math.min(2, Math.max(0.3, +(z - Math.sign(e.deltaY) * 0.1).toFixed(2))))}
      >
        <div className="pointer-events-none absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}>
          <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={1} height={1}>
            <defs>
              <marker id="cv-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--muted)" />
              </marker>
            </defs>
            {data.links.map((l) => {
              const a = byId.get(l.from);
              const b = byId.get(l.to);
              if (!a || !b) return null;
              const p = route(a, b, data.cards);
              const on = sel?.type === "link" && sel.id === l.id;
              return (
                <g key={l.id} className="pointer-events-auto cursor-pointer" onPointerDown={(e) => { e.stopPropagation(); setSel({ type: "link", id: l.id }); }}>
                  <path d={p.d} fill="none" stroke="transparent" strokeWidth={12} />
                  <path d={p.d} fill="none" stroke={on ? "var(--accent)" : "var(--muted)"} strokeWidth={on ? 2.5 : 1.5} markerEnd="url(#cv-arrow)" />
                  {l.label && <text x={p.mx} y={p.my - 6} textAnchor="middle" fontSize={12} fill="var(--text)" stroke="var(--bg)" strokeWidth={4} paintOrder="stroke">{l.label}</text>}
                </g>
              );
            })}
          </svg>
          {data.cards.map((c) => (
            <CardView
              key={c.id}
              card={c}
              memory={c.ref ? memById.get(c.ref) : undefined}
              selected={sel?.type === "card" && sel.id === c.id}
              connecting={!!connectFrom}
              onClick={() => clickCard(c.id)}
              onText={(text) => change({ ...data, cards: data.cards.map((k) => (k.id === c.id ? { ...k, text } : k)) })}
              onOpen={() => (c.kind === "memory" ? go("memory", c.ref) : go("artifacts", c.ref))}
              onDragStart={(e, kind) => {
                e.stopPropagation();
                drag.current = { kind, id: c.id, sx: e.clientX, sy: e.clientY, ox: c.x, oy: c.y, ow: c.w, oh: c.h };
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              }}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
            />
          ))}
        </div>
        {data.cards.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted">Add a note, a memory or an image from the bar above.</div>
        )}
      </div>
      <Picker kind={picking} onClose={() => setPicking(null)} onPick={(ref) => { addCard({ kind: picking!, ref }); setPicking(null); }} />
    </div>
  );
}

/** The arrow between two cards: straight when nothing is in the way, else the bend that passes behind the fewest cards. */
function route(a: Card, b: Card, cards: Card[]) {
  const others = cards.filter((c) => c !== a && c !== b);
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const len = Math.hypot(cb.x - ca.x, cb.y - ca.y) || 1;
  let best: { d: string; mx: number; my: number; hits: number } | null = null;
  for (const bend of [0, 120, -120, 220, -220, 340, -340, 480, -480]) {
    const q = { x: (ca.x + cb.x) / 2 - ((cb.y - ca.y) / len) * bend, y: (ca.y + cb.y) / 2 + ((cb.x - ca.x) / len) * bend };
    const [x1, y1, x2, y2] = edge(a, b, bend ? q : undefined);
    const at = (t: number) => ({ x: (1 - t) ** 2 * x1 + 2 * t * (1 - t) * q.x + t * t * x2, y: (1 - t) ** 2 * y1 + 2 * t * (1 - t) * q.y + t * t * y2 });
    const line = (t: number) => (bend ? at(t) : { x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t });
    let hits = 0;
    for (let i = 1; i < 40; i++) {
      const p = line(i / 40);
      if (others.some((c) => p.x > c.x - 4 && p.x < c.x + c.w + 4 && p.y > c.y - 4 && p.y < c.y + c.h + 4)) hits++;
    }
    const mid = line(0.5);
    if (!best || hits < best.hits) best = { d: bend ? `M ${x1} ${y1} Q ${q.x} ${q.y} ${x2} ${y2}` : `M ${x1} ${y1} L ${x2} ${y2}`, mx: mid.x, my: mid.y, hits };
    if (!hits) break;
  }
  return best!;
}

/** Where an arrow starts and ends: on the cards' edges, toward the other card (or toward the bend). */
function edge(a: Card, b: Card, via?: { x: number; y: number }): [number, number, number, number] {
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const clip = (c: Card, from: { x: number; y: number }, to: { x: number; y: number }) => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const t = Math.min(dx ? c.w / 2 / Math.abs(dx) : Infinity, dy ? c.h / 2 / Math.abs(dy) : Infinity, 1);
    return { x: from.x + dx * t, y: from.y + dy * t };
  };
  const p1 = clip(a, ca, via ?? cb);
  const p2 = clip(b, cb, via ?? ca);
  return [p1.x, p1.y, p2.x, p2.y];
}

function CardView({
  card, memory, selected, connecting, onClick, onText, onOpen, onDragStart, onPointerMove, onPointerUp,
}: {
  card: Card;
  memory?: Memory;
  selected: boolean;
  connecting: boolean;
  onClick: () => void;
  onText: (t: string) => void;
  onOpen: () => void;
  onDragStart: (e: React.PointerEvent, kind: "move" | "resize") => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: () => void;
}) {
  const { project } = useApp();
  const img = useRpc<{ title: string; data_url: string | null; text: string | null }>(card.kind === "artifact" ? "artifacts.content" : null, { project_id: project!.id, id: card.ref });
  const [editing, setEditing] = useState(false);
  const bar = card.color && COLORS[card.color] ? COLORS[card.color] : "var(--line)";
  const title = card.kind === "memory" ? memory?.title ?? "(memory not found)" : card.kind === "artifact" ? img.data?.title || "Artifact" : card.color && COLORS[card.color] ? `Note from ${card.color === "codex" ? "Codex" : "Claude"}` : "Note";
  return (
    <div
      className={cn("pointer-events-auto absolute flex flex-col overflow-hidden rounded-md border bg-panel shadow-sm", selected ? "border-accent ring-1 ring-accent" : "border-line", connecting && "cursor-crosshair")}
      style={{ left: card.x, top: card.y, width: card.w, height: card.h }}
      onPointerDown={(e) => { e.stopPropagation(); onClick(); }}
    >
      <div
        className="flex shrink-0 cursor-move items-center gap-1 px-2 py-1 text-[11px] font-medium"
        style={{ borderTop: `3px solid ${bar}` }}
        onPointerDown={(e) => { onClick(); onDragStart(e, "move"); }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      >
        {card.kind === "memory" ? <Brain size={11} /> : card.kind === "artifact" ? img.data?.text != null ? <FileText size={11} /> : <ImageIcon size={11} /> : <StickyNote size={11} />}
        <span className="flex-1 truncate">{title}</span>
        {card.kind !== "note" && (
          <button className="text-muted hover:text-text" title="Open" onPointerDown={(e) => e.stopPropagation()} onClick={onOpen}><ExternalLink size={11} /></button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-2 pb-2 text-xs">
        {card.kind === "note" && !editing && (
          <div className="h-full cursor-text overflow-auto" title="Click to edit" onPointerDown={(e) => { e.stopPropagation(); onClick(); if (!connecting) setEditing(true); }}>
            <Markdown text={card.text ?? ""} />
          </div>
        )}
        {card.kind === "note" && editing && (
          <textarea autoFocus onBlur={() => setEditing(false)} className="h-full w-full resize-none bg-transparent outline-none" value={card.text ?? ""} onPointerDown={(e) => e.stopPropagation()} onChange={(e) => onText(e.target.value)} />
        )}
        {card.kind === "memory" && (memory?.locked ? <p className="text-muted">Locked note</p> : <Markdown className="text-muted" text={(memory?.content ?? "").slice(0, 1500)} />)}
        {card.kind === "artifact" && (img.data?.data_url ? <img src={img.data.data_url} alt="" className="h-full w-full object-contain" draggable={false} /> : img.data?.text != null ? <div className="h-full overflow-auto"><Markdown className="text-muted" text={img.data.text.slice(0, 4000)} /></div> : <p className="text-muted">{img.data ? "No preview for this kind of file. Open it with the arrow above." : img.error ? "This artifact isn't there any more." : "Loading"}</p>)}
      </div>
      <div className="absolute bottom-0 right-0 h-3 w-3 cursor-nwse-resize" onPointerDown={(e) => onDragStart(e, "resize")} onPointerMove={onPointerMove} onPointerUp={onPointerUp} />
    </div>
  );
}

function Picker({ kind, onClose, onPick }: { kind: "memory" | "artifact" | null; onClose: () => void; onPick: (ref: string) => void }) {
  const { project } = useApp();
  const [q, setQ] = useState("");
  const mems = useRpc<{ id: string; title: string }[]>(kind === "memory" ? "memories.titles" : null, { project_id: project!.id, text: q });
  const arts = useRpc<{ id: string; title: string; kind: string }[]>(kind === "artifact" ? "artifacts.list" : null, { project_id: project!.id });
  const items = kind === "memory" ? mems.data ?? [] : (arts.data ?? []).filter((a) => ["image", "mockup", "screenshot"].includes(a.kind) && a.title.toLowerCase().includes(q.toLowerCase()));
  return (
    <Modal open={!!kind} onClose={onClose} title={kind === "memory" ? "Add a memory" : "Add an image"}>
      <Input autoFocus placeholder="Search by title" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="mt-2 max-h-72 overflow-auto rounded-md border border-line">
        {items.length === 0 && <p className="p-3 text-xs text-muted">Nothing found.</p>}
        {items.map((x) => (
          <button key={x.id} className="block w-full border-b border-line px-3 py-1.5 text-left text-xs hover:bg-hover/50" onClick={() => onPick(x.id)}>
            {x.title}
          </button>
        ))}
      </div>
    </Modal>
  );
}
