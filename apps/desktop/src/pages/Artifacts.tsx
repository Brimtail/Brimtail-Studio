// Shared artifacts: images, mockups, screenshots, logs, diffs, test results and documents the agents
// (or you) shared, with every version kept, comparison between versions, and reviews.
import { useEffect, useState } from "react";
import { Archive, FileText, GitCompare, Image as ImageIcon, Plus, Trash2, Upload } from "lucide-react";
import type { Artifact, ArtifactKind } from "@brimtail/shared-types";
import { ARTIFACT_KINDS } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Field, Input, Modal, NoProject, PageHeader, Select, Tabs, Textarea, agentTone, cn, ask } from "../components/ui";
import { DiffView, fmtSize, type DiffLine } from "../components/DiffView";
import { Markdown } from "../components/Markdown";

const STATUS_TONE: Record<string, string> = { in_review: "yellow", approved: "green", changes_requested: "red", archived: "gray" };

/** Evidence (shared for information, no review) is labelled as such rather than "Approved". */
function StatusBadge({ a }: { a: Artifact }) {
  if (a.needs_review === false && a.status !== "archived") return <Badge tone="gray">Evidence</Badge>;
  return <Badge tone={STATUS_TONE[a.status]}>{label(a.status)}</Badge>;
}

export default function ArtifactsPage() {
  const { project, pageArg } = useApp();
  const [filter, setFilter] = useState<"open" | "approved" | "all">("open");
  const [sel, setSel] = useState<string | null>(pageArg?.startsWith("art_") ? pageArg : null);
  const [sharing, setSharing] = useState(false);
  const list = useRpc<Artifact[]>(project ? "artifacts.list" : null, { project_id: project?.id, include_archived: filter === "all" }, ["artifacts"]);
  useEffect(() => {
    if (pageArg?.startsWith("art_")) setSel(pageArg);
  }, [pageArg]);
  if (!project) return <NoProject />;
  const items = (list.data ?? []).filter((a) =>
    filter === "open" ? a.needs_review !== false && (a.status === "in_review" || a.status === "changes_requested") : filter === "approved" ? a.status === "approved" : true,
  );

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Artifacts"
        subtitle="Things the agents share with each other and with you: mockups, screenshots, logs, diffs, test results, documents. Every version is kept, so you can compare them."
        actions={<Button variant="primary" onClick={() => setSharing(true)}><Plus size={14} /> Share an artifact</Button>}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex w-80 shrink-0 flex-col border-r border-line">
          <div className="border-b border-line p-2">
            <Tabs value={filter} onChange={setFilter} items={[{ value: "open", label: "Needs review" }, { value: "approved", label: "Approved" }, { value: "all", label: "All" }]} />
          </div>
          <div className="flex-1 overflow-auto">
            {items.length === 0 && <p className="p-4 text-xs text-muted">{filter === "open" ? "Nothing waiting for review." : "No artifacts yet. Agents share them with artifact_share."}</p>}
            {items.map((a) => (
              <button key={a.id} onClick={() => setSel(a.id)} className={cn("flex w-full items-start gap-2.5 border-b border-line/60 px-3 py-2.5 text-left hover:bg-hover/50", sel === a.id && "bg-hover")}>
                {["image", "mockup", "screenshot"].includes(a.kind) ? <ImageIcon size={15} className="mt-0.5 shrink-0 text-accent" /> : <FileText size={15} className="mt-0.5 shrink-0 text-muted" />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium">{a.title}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                    <StatusBadge a={a} />
                    <Badge tone={agentTone(a.created_by)}>{a.created_by}</Badge>
                    <span>v{a.version}</span>
                    <span>{fmtTime(a.updated_at)}</span>
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0 flex-1 overflow-auto">{sel ? <ArtifactDetail id={sel} onGone={() => setSel(null)} /> : <Empty title="Select an artifact">Pick one on the left to see it, its versions and its reviews.</Empty>}</div>
      </div>
      <ShareModal open={sharing} onClose={() => setSharing(false)} onShared={(id) => (setSel(id), setSharing(false))} />
    </div>
  );
}

interface Content { version: number; mime: string; size: number; text: string | null; truncated: boolean; data_url: string | null; stored_path: string }

function ArtifactDetail({ id, onGone }: { id: string; onGone: () => void }) {
  const { project, go } = useApp();
  const act = useAction();
  const a = useRpc<Artifact>("artifacts.get", { project_id: project!.id, id }, ["artifacts"]);
  const [version, setVersion] = useState<number | null>(null);
  const [compare, setCompare] = useState<number | null>(null);
  const [comment, setComment] = useState("");
  const [newVersion, setNewVersion] = useState(false);
  const art = a.data;
  const v = version ?? art?.version ?? null;
  const content = useRpc<Content>(art && v ? "artifacts.content" : null, { project_id: project!.id, id, version: v }, ["artifacts"]);
  const cmp = useRpc<{ same: boolean; text: boolean; added?: number; removed?: number; lines?: DiffLine[]; from_size?: number; to_size?: number }>(
    art && v && compare ? "artifacts.compare" : null,
    { project_id: project!.id, id, from: compare, to: v },
  );
  useEffect(() => {
    setVersion(null);
    setCompare(null);
  }, [id]);
  if (a.error) return <Empty title="Not found">{a.error}</Empty>;
  if (!art) return null;
  const review = (verdict: string) =>
    act(() => rpc("artifacts.review", { project_id: project!.id, id, verdict, comment }), verdict === "approved" ? "Approved" : verdict === "comment" ? "Comment added" : "Sent back for changes").then((r) => r && setComment(""));
  const cur = art.versions?.find((x) => x.version === v);

  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{art.title}</h2>
        <StatusBadge a={art} />
        <Badge>{label(art.kind)}</Badge>
        {art.task_id && <button className="text-xs text-accent hover:underline" onClick={() => go("tasks", art.task_id!)}>Open task</button>}
        <div className="flex-1" />
        {art.status !== "archived" && <Button size="sm" onClick={() => setNewVersion(true)}><Upload size={13} /> New version</Button>}
        {art.status !== "archived" && <Button size="sm" variant="ghost" onClick={() => act(() => rpc("artifacts.archive", { project_id: project!.id, id }), "Archived")}><Archive size={13} /> Archive</Button>}
        <Button size="sm" variant="ghost" onClick={async () => (await ask(`Delete "${art.title}" and all ${art.version} version(s)? This can't be undone.`)) && act(() => rpc("artifacts.delete", { project_id: project!.id, id }), "Deleted").then((r) => r && onGone())}><Trash2 size={13} /> Delete</Button>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted">Version</span>
        <Select className="h-7 w-32" value={v ?? ""} onChange={(e) => setVersion(Number(e.target.value))}>
          {art.versions?.map((x) => <option key={x.version} value={x.version}>v{x.version}{x.version === art.version ? " (latest)" : ""}</option>)}
        </Select>
        {(art.versions?.length ?? 0) > 1 && (
          <>
            <GitCompare size={13} className="ml-2 text-muted" />
            <span className="text-muted">Compare with</span>
            <Select className="h-7 w-28" value={compare ?? ""} onChange={(e) => setCompare(e.target.value ? Number(e.target.value) : null)}>
              <option value="">—</option>
              {art.versions?.filter((x) => x.version !== v).map((x) => <option key={x.version} value={x.version}>v{x.version}</option>)}
            </Select>
          </>
        )}
        {cur && <span className="text-muted">· by {cur.created_by} · {fmtTime(cur.created_at)} · {fmtSize(cur.size)}{cur.source_path ? ` · from ${cur.source_path}` : ""}</span>}
      </div>
      {cur?.note && <p className="rounded-md bg-panel-2 px-3 py-2 text-xs">{cur.note}</p>}

      {compare && cmp.data ? (
        <Card title={`v${compare} → v${v}`}>
          {cmp.data.same ? <p className="text-xs text-muted">These two versions are identical.</p> : cmp.data.text ? (
            <>
              <p className="mb-2 text-xs text-muted"><span className="text-emerald-400">+{cmp.data.added}</span> <span className="text-red-400">−{cmp.data.removed}</span> lines</p>
              <DiffView lines={cmp.data.lines ?? []} />
            </>
          ) : <CompareImages id={id} from={compare} to={v!} sizes={[cmp.data.from_size!, cmp.data.to_size!]} />}
        </Card>
      ) : (
        <Card>
          <Preview c={content.data} />
        </Card>
      )}

      {newVersion && <ShareModal open artifact={art} onClose={() => setNewVersion(false)} onShared={() => (setNewVersion(false), setVersion(null), setCompare(null))} />}
      <Card title="Reviews">
        <div className="space-y-2">
          {(art.reviews ?? []).length === 0 && <p className="text-xs text-muted">No reviews yet.</p>}
          {art.reviews?.map((r) => (
            <div key={r.id} className="rounded-md border border-line px-3 py-2 text-xs">
              <div className="mb-1 flex items-center gap-2">
                <Badge tone={agentTone(r.reviewer)}>{r.reviewer}</Badge>
                <Badge tone={r.verdict === "approved" ? "green" : r.verdict === "changes_requested" ? "red" : "gray"}>{label(r.verdict)}</Badge>
                <span className="text-muted">v{r.version} · {fmtTime(r.created_at)}</span>
              </div>
              {r.comment && <Markdown text={r.comment} className="text-[12.5px]" />}
            </div>
          ))}
        </div>
        {art.status !== "archived" && (
          <div className="mt-3 space-y-2">
            <Textarea placeholder={`Your review of v${art.version}…`} value={comment} onChange={(e) => setComment(e.target.value)} className="min-h-16" />
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => review("approved")}>Approve v{art.version}</Button>
              <Button onClick={() => review("changes_requested")} disabled={!comment.trim()}>Request changes</Button>
              <Button variant="ghost" onClick={() => review("comment")} disabled={!comment.trim()}>Comment only</Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

function Preview({ c }: { c?: Content }) {
  if (!c) return <p className="text-xs text-muted">Loading…</p>;
  if (c.data_url) return <img src={c.data_url} alt="" className="mx-auto max-h-[60vh] max-w-full rounded-md border border-line object-contain" />;
  if (c.text !== null)
    return c.mime === "text/markdown" ? <Markdown text={c.text} /> : <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap font-mono text-[12px]">{c.text}{c.truncated && "\n… (first 200 KB)"}</pre>;
  return <p className="text-xs text-muted">{c.mime}, {fmtSize(c.size)}. No preview for this type. Stored at <span className="font-mono">{c.stored_path}</span></p>;
}

function CompareImages({ id, from, to, sizes }: { id: string; from: number; to: number; sizes: [number, number] }) {
  const { project } = useApp();
  const A = useRpc<Content>("artifacts.content", { project_id: project!.id, id, version: from });
  const B = useRpc<Content>("artifacts.content", { project_id: project!.id, id, version: to });
  return (
    <div className="grid grid-cols-2 gap-3">
      {[A.data, B.data].map((c, i) => (
        <div key={i}>
          <div className="mb-1 text-xs text-muted">v{i ? to : from} · {fmtSize(sizes[i])}</div>
          {c?.data_url ? <img src={c.data_url} alt="" className="max-h-[50vh] w-full rounded-md border border-line object-contain" /> : <p className="text-xs text-muted">No preview.</p>}
        </div>
      ))}
    </div>
  );
}

function ShareModal({ open, onClose, onShared, artifact }: { open: boolean; onClose: () => void; onShared: (id: string) => void; artifact?: Artifact }) {
  const { project } = useApp();
  const act = useAction();
  const latest = artifact?.versions?.[0];
  const [f, setF] = useState({
    title: "",
    kind: "document" as ArtifactKind,
    source: (latest && !latest.source_path ? "text" : "path") as "path" | "text",
    path: latest?.source_path ?? "",
    content: "",
    filename: "notes.md",
    note: "",
    review_by: "" as "" | "codex" | "claude",
  });
  const submit = () =>
    act(() =>
      rpc<Artifact>("artifacts.share", {
        project_id: project!.id,
        ...(artifact ? { artifact_id: artifact.id } : { title: f.title, kind: f.kind }),
        note: f.note,
        review_by: f.review_by || null,
        ...(f.source === "path" ? { path: f.path } : { content: f.content, filename: f.filename }),
      }),
    artifact ? `Version ${artifact.version + 1} shared` : "Shared").then((r) => r && onShared(r.id));
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={artifact ? `New version of "${artifact.title}"` : "Share an artifact"}
      footer={<Button variant="primary" onClick={submit} disabled={!artifact && !f.title.trim()}>Share</Button>}
    >
      <div className="space-y-3">
        {artifact ? (
          <p className="text-xs text-muted">Version {artifact.version + 1}. Earlier versions are kept for comparison, and this one goes back to "in review".</p>
        ) : (
          <>
            <Field label="Title"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
            <Field label="Kind"><Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as ArtifactKind })}>{ARTIFACT_KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</Select></Field>
          </>
        )}
        <Tabs value={f.source} onChange={(v) => setF({ ...f, source: v })} items={[{ value: "path", label: "A file in the project folder" }, { value: "text", label: "Text" }]} />
        {f.source === "path" ? (
          <Field label="Path" hint="Relative to the project folder, e.g. docs/mockup.png"><Input value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} /></Field>
        ) : (
          <>
            <Field label="File name" hint="The extension sets the type (.md, .txt, .log, .json…)"><Input value={f.filename} onChange={(e) => setF({ ...f, filename: e.target.value })} /></Field>
            <Field label="Content"><Textarea className="min-h-32 font-mono text-xs" value={f.content} onChange={(e) => setF({ ...f, content: e.target.value })} /></Field>
          </>
        )}
        <Field label="Note (optional)"><Input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <Field label="Ask for a review from" hint="The agent gets a review request in chat. If managed mode is on for it, that wakes it and uses some of its usage.">
          <Select value={f.review_by} onChange={(e) => setF({ ...f, review_by: e.target.value as "" | "codex" | "claude" })}>
            <option value="">Nobody: I'll review it myself</option>
            <option value="claude">Claude</option>
            <option value="codex">Codex</option>
          </Select>
        </Field>
      </div>
    </Modal>
  );
}
