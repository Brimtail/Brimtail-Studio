// Memory Vault tools: bulk review bar, duplicates & conflicts, and "what the agent sees".
import { useState } from "react";
import type { AgentId } from "@brimtail/shared-types";
import { VERIFICATION } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Modal, Select, Tabs, Toggle, statusTone } from "../components/ui";

/** Actions on every selected memory at once. */
export function BulkBar({ ids, allIds, onSelect, onDone }: { ids: string[]; allIds: string[]; onSelect: (ids: string[]) => void; onDone: () => void }) {
  const { project } = useApp();
  const act = useAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  if (!project || !ids.length) return null;
  const run = (action: string, extra: Record<string, unknown> = {}) =>
    act(() => rpc("memories.bulk", { project_id: project.id, ids, action, ...extra }), `${ids.length} memor${ids.length === 1 ? "y" : "ies"} updated`).then((r) => r && onDone());
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-accent/10 px-4 py-2 text-xs">
      <b>{ids.length} selected</b>
      <Button size="sm" variant="ghost" onClick={() => onSelect(allIds)}>Select all {allIds.length}</Button>
      <Button size="sm" variant="ghost" onClick={() => onSelect([])}>Clear</Button>
      <span className="mx-1 h-4 w-px bg-line" />
      <Button size="sm" onClick={() => run("approve")}>Approve</Button>
      <Button size="sm" onClick={() => run("reject")} title="Rejected memories are hidden from the agents">Reject</Button>
      <Button size="sm" variant="ghost" onClick={() => run("pending")}>Back to review</Button>
      <Button size="sm" variant="ghost" onClick={() => run("pin")}>Pin</Button>
      <Button size="sm" variant="ghost" onClick={() => run("unpin")}>Unpin</Button>
      <Button size="sm" variant="ghost" onClick={() => run("archive")}>Archive</Button>
      <Button size="sm" variant="ghost" onClick={() => run("unarchive")}>Restore</Button>
      <Select className="h-7 w-40 text-xs" value="" onChange={(e) => e.target.value && run("verify", { verification: e.target.value })}>
        <option value="">Mark as…</option>
        {VERIFICATION.map((v) => <option key={v} value={v}>{v}</option>)}
      </Select>
      <Button size="sm" variant="danger" onClick={() => setConfirmDelete(true)}>Delete</Button>
      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title={`Delete ${ids.length} memor${ids.length === 1 ? "y" : "ies"} permanently?`}>
        <p className="text-sm">This can't be undone (archive keeps them instead). Their revision history and links are deleted too.</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="danger" onClick={() => { setConfirmDelete(false); run("delete"); }}>Delete permanently</Button>
        </div>
      </Modal>
    </div>
  );
}

interface PairSide { id: string; title: string; category: string; verification: string; review_status: string; updated_at: string; content: string }
interface Pair { kind: "duplicate" | "conflict"; a: PairSide; b: PairSide; title_similarity: number; content_similarity: number; reason: string }

/** Likely duplicates and conflicts across the project, with merge / conflict / dismiss. */
export function MemoryHealth({ onOpen }: { onOpen: (id: string) => void }) {
  const { project } = useApp();
  const act = useAction();
  const h = useRpc<{ pairs: Pair[]; scanned: number; capped: boolean }>(project ? "memories.health" : null, { project_id: project?.id }, ["memories"]);
  const [kind, setKind] = useState<"all" | "duplicate" | "conflict">("all");
  const [append, setAppend] = useState(false);
  if (!project) return null;
  const pairs = (h.data?.pairs ?? []).filter((p) => kind === "all" || p.kind === kind);
  const counts = { duplicate: h.data?.pairs.filter((p) => p.kind === "duplicate").length ?? 0, conflict: h.data?.pairs.filter((p) => p.kind === "conflict").length ?? 0 };
  const merge = (keep: string, other: string) =>
    act(() => rpc("memories.merge", { project_id: project.id, keep_id: keep, merge_ids: [other], append_content: append }), "Merged: the other one is archived and linked").then(() => h.reload());
  const Side = ({ m, other }: { m: PairSide; other: PairSide }) => (
    <div className="min-w-0 flex-1 space-y-1 rounded-md border border-line p-2.5">
      <button className="block w-full truncate text-left font-medium hover:underline" onClick={() => onOpen(m.id)}>{m.title}</button>
      <div className="flex flex-wrap gap-1">
        <Badge>{label(m.category)}</Badge>
        <Badge tone={statusTone(m.verification)}>{m.verification}</Badge>
        {m.review_status !== "approved" && <Badge tone={statusTone(m.review_status)}>{label(m.review_status)}</Badge>}
        <span className="text-[11px] text-muted">{fmtTime(m.updated_at)}</span>
      </div>
      <p className="line-clamp-4 whitespace-pre-wrap text-xs text-muted">{m.content}</p>
      <Button size="sm" onClick={() => merge(m.id, other.id)}>Keep this one</Button>
    </div>
  );
  return (
    <div className="h-full space-y-3 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={kind} onChange={setKind} items={[{ value: "all", label: `All (${counts.duplicate + counts.conflict})` }, { value: "duplicate", label: `Duplicates (${counts.duplicate})` }, { value: "conflict", label: `Conflicts (${counts.conflict})` }]} />
        <Toggle checked={append} onChange={setAppend} label={<span className="text-xs">When merging, add the other one's text to the kept one</span>} />
        <span className="flex-1" />
        <span className="text-[11px] text-muted">Checked {h.data?.scanned ?? 0} active memories by word overlap, on this PC.{h.data?.capped ? " Only the newest 1,500 were checked." : ""}</span>
      </div>
      {pairs.length === 0 && <Empty title="Nothing to tidy up">No likely duplicates or conflicts{kind !== "all" ? " of this kind" : ""}. Rejected and archived memories aren't checked.</Empty>}
      {pairs.map((p) => (
        <Card key={`${p.a.id}${p.b.id}`} title={<span className="flex items-center gap-2">{p.kind === "conflict" ? <Badge tone="red">Possible conflict</Badge> : <Badge tone="yellow">Possible duplicate</Badge>}<span className="font-normal text-muted">{p.reason} · {Math.round(p.content_similarity * 100)}% same words</span></span>}>
          <div className="flex gap-3"><Side m={p.a} other={p.b} /><Side m={p.b} other={p.a} /></div>
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            <span className="text-muted">"Keep this one" archives the other and links it as merged.</span>
            <span className="flex-1" />
            {p.kind === "conflict" && (
              <Button size="sm" onClick={() => act(() => rpc("memories.mark_conflict", { project_id: project.id, a: p.a.id, b: p.b.id }), "Both marked conflicting").then(() => h.reload())} title="Keep both, flagged, so agents know they disagree">Keep both, flag as conflicting</Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => act(() => rpc("memories.dismiss_pair", { project_id: project.id, a: p.a.id, b: p.b.id }), "Won't suggest this pair again").then(() => h.reload())}>
              {p.kind === "conflict" ? "They don't conflict" : "Not duplicates"}
            </Button>
          </div>
        </Card>
      ))}
    </div>
  );
}

/** Exactly what an agent gets when it starts (project_get_context), and what's kept from it. */
export function ContextPreview({ onOpen }: { onOpen: (id: string) => void }) {
  const { project } = useApp();
  const [agent, setAgent] = useState<AgentId>("claude");
  const [raw, setRaw] = useState(false);
  const p = useRpc<{ context: any; hidden: { id: string; title: string; reason: string }[]; size_chars: number; approx_tokens: number }>(
    project ? "memories.context_preview" : null,
    { project_id: project?.id, agent },
    ["memories", "tasks", "team", "handoffs"],
  );
  if (!project) return null;
  const c = p.data?.context;
  const MemList = ({ title, items }: { title: string; items?: { id: string; title: string; verification?: string }[] }) => (
    <div>
      <div className="mb-1 text-xs font-semibold">{title} <span className="font-normal text-muted">({items?.length ?? 0})</span></div>
      {!items?.length ? <div className="text-xs text-muted">None</div> : (
        <ul className="space-y-0.5 text-xs">
          {items.map((m) => (
            <li key={m.id} className="flex items-center gap-1.5">
              <button className="truncate text-left hover:underline" onClick={() => onOpen(m.id)}>{m.title}</button>
              {m.verification && <Badge tone={statusTone(m.verification)}>{m.verification}</Badge>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  return (
    <div className="h-full space-y-3 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <Tabs value={agent} onChange={setAgent} items={[{ value: "claude", label: "Claude" }, { value: "codex", label: "Codex" }]} />
        <span className="text-muted">What {agent === "claude" ? "Claude" : "Codex"} reads first in every session (project_get_context). About {p.data?.approx_tokens.toLocaleString() ?? "…"} tokens.</span>
        <span className="flex-1" />
        <Toggle checked={raw} onChange={setRaw} label={<span>Show raw</span>} />
      </div>
      {raw ? (
        <pre className="max-h-[70vh] overflow-auto rounded-md border border-line p-3 text-[11px]">{JSON.stringify(c, null, 2)}</pre>
      ) : c ? (
        <div className="grid grid-cols-2 gap-3">
          <Card title="Requirements and memories">
            <div className="space-y-3">
              <MemList title="Requirements (full text)" items={c.requirement_memories} />
              <MemList title="Pinned" items={c.pinned_memories} />
              <MemList title="Decisions" items={c.decisions} />
              <MemList title="Most recent" items={c.recent_memories} />
              <div className="text-[11px] text-muted">{c.memory_count} memories visible to agents in all; the rest they find with search.</div>
            </div>
          </Card>
          <div className="space-y-3">
            <Card title={`Open tasks (${c.open_tasks?.length ?? 0})`}>
              <ul className="space-y-0.5 text-xs">{(c.open_tasks ?? []).map((t: any) => <li key={t.id}>{t.title} <span className="text-muted">· {label(t.status)} · {t.assigned_agent ?? "unassigned"}</span></li>)}</ul>
            </Card>
            <Card title="Last handoff and checkpoint">
              <div className="space-y-1 text-xs">
                <div>{c.last_handoff ? `${c.last_handoff.from} → ${c.last_handoff.to}: ${c.last_handoff.reason} (${c.last_handoff.status})` : "No handoff yet"}</div>
                <div className="text-muted">{c.last_checkpoint ? c.last_checkpoint.summary : "No checkpoint yet"}</div>
              </div>
            </Card>
            <Card title={`Hidden from agents (${p.data?.hidden.length ?? 0})`}>
              {!p.data?.hidden.length ? <div className="text-xs text-muted">Nothing is hidden.</div> : (
                <ul className="space-y-0.5 text-xs">
                  {p.data.hidden.map((m) => <li key={m.id}><button className="hover:underline" onClick={() => onOpen(m.id)}>{m.title}</button> <span className="text-muted">· {m.reason}</span></li>)}
                </ul>
              )}
            </Card>
          </div>
        </div>
      ) : null}
    </div>
  );
}
