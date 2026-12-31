import { useEffect, useRef, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { ChevronDown, ChevronRight, ClipboardList, Info, ListChecks, MessagesSquare, Paperclip, Pause, Play, Plus, Reply, Search, Send, Trash2, X } from "lucide-react";
import { Markdown } from "../components/Markdown";
import type { Conversation, ManagedState, Message, MessageKind } from "@brimtail/shared-types";
import { MESSAGE_KINDS } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { MyPicture, ProfileModal, useMe } from "../components/Profile";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, Field, Input, Modal, NoProject, Select, Textarea, agentTone, cn, ask } from "../components/ui";

export default function ChatPage() {
  const { project, pageArg } = useApp();
  const act = useAction();
  const convs = useRpc<Conversation[]>(project ? "conversations.list" : null, { project_id: project?.id }, ["messages"]);
  const [sel, setSel] = useState<string | null>(pageArg && pageArg.startsWith("cnv_") ? pageArg : null);
  const [creating, setCreating] = useState(false);
  const [nf, setNf] = useState({ title: "", kind: "group", max_turns: 20 });
  useEffect(() => {
    if (!sel && convs.data?.length) setSel(convs.data[0].id);
  }, [convs.data, sel]);
  if (!project) return <NoProject />;
  const current = convs.data?.find((c) => c.id === sel) ?? null;

  return (
    <div className="flex h-full flex-col">
      <PanelGroup direction="horizontal" className="min-h-0 flex-1" autoSaveId="chat-panels">
        <Panel defaultSize={24} minSize={16}>
          <div className="flex h-full flex-col border-r border-line">
            <div className="flex items-center justify-between border-b border-line px-3 h-11">
              <span className="font-semibold">Conversations</span>
              <Button size="icon" variant="ghost" onClick={() => setCreating(true)} title="New conversation"><Plus size={15} /></Button>
            </div>
            <div className="flex-1 overflow-auto p-1.5">
              {(convs.data ?? []).length === 0 && <p className="p-4 text-xs text-muted">No conversations yet. Sending a message creates "General".</p>}
              {(convs.data ?? []).map((c) => (
                <div key={c.id} className="group relative">
                  <button onClick={() => setSel(c.id)} className={cn("w-full rounded-md px-2.5 py-2 pr-8 text-left", sel === c.id ? "bg-hover" : "hover:bg-hover/50")}>
                    <div className="flex items-center gap-2">
                      <span className="flex-1 truncate font-medium">{c.title}</span>
                      {c.status !== "open" && <Badge tone={c.status === "limit_reached" ? "red" : "gray"}>{label(c.status)}</Badge>}
                    </div>
                    <div className="text-[11px] text-muted">{label(c.kind)} · {c.turn_count}/{c.max_turns} agent turns</div>
                  </button>
                  <button
                    title="Delete conversation"
                    className="absolute right-1.5 top-2 rounded p-1 text-muted opacity-0 transition-opacity hover:bg-hover hover:text-red-400 group-hover:opacity-100"
                    onClick={async () =>
                      (await ask(`Delete the conversation "${c.title}" and all its messages? This can't be undone.`)) &&
                      act(() => rpc("conversations.delete", { project_id: project.id, id: c.id }), "Conversation deleted").then(() => sel === c.id && setSel(null))
                    }
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </Panel>
        <PanelResizeHandle className="w-px bg-line hover:bg-accent" />
        <Panel>{current ? <Thread key={current.id} conv={current} /> : <Thread key="general" conv={null} />}</Panel>
      </PanelGroup>
      <Modal
        open={creating}
        onClose={() => setCreating(false)}
        title="New conversation"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" disabled={!nf.title.trim()} onClick={() => act(() => rpc<Conversation>("conversations.create", { project_id: project.id, ...nf }), "Created").then((c) => { if (c) { setSel(c.id); setCreating(false); } })}>Create</Button>
          </>
        }
      >
        <Field label="Title"><Input value={nf.title} onChange={(e) => setNf({ ...nf, title: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Kind"><Select value={nf.kind} onChange={(e) => setNf({ ...nf, kind: e.target.value })}>{["group", "direct", "review", "handoff"].map((k) => <option key={k} value={k}>{label(k)}</option>)}</Select></Field>
          <Field label="Agent turn limit" hint="Agents stop when this is reached, protecting your usage."><Input type="number" min={1} max={500} value={nf.max_turns} onChange={(e) => setNf({ ...nf, max_turns: Number(e.target.value) })} /></Field>
        </div>
      </Modal>
    </div>
  );
}

const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", user: "You", system: "Brimtail" };

/** Your own name and picture (click it to change them). */
function MyAvatar() {
  const me = useMe();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="rounded-full" title="Change your name and picture" onClick={() => setOpen(true)}><MyPicture {...me} /></button>
      <ProfileModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/** Workers have their AI's color, with their number on the picture. */
function Avatar({ who, name }: { who: string; name?: string | null }) {
  const number = name?.match(/-Worker-(\d+)$/)?.[1];
  const bg = who === "claude" ? "bg-[var(--claude)]" : who === "codex" ? "bg-[var(--codex)]" : "bg-zinc-600";
  return (
    <span className={cn("relative grid h-8 w-8 shrink-0 place-items-center rounded-full text-[13px] font-semibold text-white", bg)}>
      {(NAMES[who] ?? who)[0]}
      {number && <span className="absolute -bottom-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full border border-line bg-panel px-0.5 text-[10px] font-bold text-fg">{number}</span>}
    </span>
  );
}

/** Kinds that carry a task and get a task card under the text. */
const TASK_KINDS = new Set(["task_assignment", "review_request", "review_result", "completion", "handoff_request"]);

function TaskChip({ taskId }: { taskId: string }) {
  const { project, go } = useApp();
  const t = useRpc<{ task: { id: string; title: string; status: string; priority: string; acceptance_criteria: { done: boolean }[]; assigned_agent: string | null } }>(
    "tasks.get",
    { project_id: project!.id, id: taskId },
    ["tasks"],
  );
  const task = t.data?.task;
  if (!task) return null;
  const done = task.acceptance_criteria.filter((c) => c.done).length;
  return (
    <button onClick={() => go("tasks", task.id)} className="mt-2 flex w-full items-center gap-2 rounded-md border border-line bg-panel-2 px-2.5 py-1.5 text-left text-xs hover:border-accent/50">
      <ClipboardList size={14} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
      <Badge>{label(task.status)}</Badge>
      {task.acceptance_criteria.length > 0 && <span className="flex items-center gap-1 text-muted"><ListChecks size={12} /> {done}/{task.acceptance_criteria.length}</span>}
      {task.assigned_agent && <Badge tone={agentTone(task.assigned_agent)}>{task.assigned_agent}</Badge>}
    </button>
  );
}

/** Brimtail's own notices: a slim banner, expandable when long. Activity lines are even slimmer. */
function SystemBanner({ m, onRef }: { m: Message; onRef: OnRef }) {
  const [open, setOpen] = useState(false);
  const meta = (m.metadata ?? {}) as any;
  const activity = !!meta.activity;
  const long = m.body.length > 160;
  const warn = !!meta.lock_warning || /out of usage|blocked|limit/i.test(m.body.slice(0, 80));
  return (
    <div className="flex justify-center">
      <div
        className={cn(
          "flex max-w-[85%] items-start gap-2 rounded-full border px-3 py-1 text-xs",
          activity ? "border-transparent text-muted" : warn ? "border-yellow-500/30 bg-yellow-500/5" : "border-line bg-panel/60",
          long && open && "rounded-lg",
        )}
      >
        <Info size={12} className={cn("mt-0.5 shrink-0", warn ? "text-yellow-500" : "text-muted")} />
        <span className={cn("min-w-0", !open && "truncate")}>{long && open ? <Markdown text={m.body} onRef={onRef} /> : m.body}</span>
        <span className="shrink-0 text-[10px] text-muted">{fmtTime(m.created_at)}</span>
        {long && (
          <button className="shrink-0 text-muted hover:text-fg" onClick={() => setOpen(!open)} title={open ? "Collapse" : "Expand"}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        )}
      </div>
    </div>
  );
}

type OnRef = (k: "task" | "memory" | "plan" | "artifact", id: string) => void;

/** Files attached to a message (stored as artifacts): image thumbnails, other files as chips. */
function Attachments({ ids }: { ids: string[] }) {
  return <div className="mt-1.5 flex flex-wrap gap-2">{ids.map((id) => <AttachmentChip key={id} id={id} />)}</div>;
}

function AttachmentChip({ id }: { id: string }) {
  const { project, go } = useApp();
  const a = useRpc<{ title: string; kind: string; versions?: { mime: string; size: number }[] }>("artifacts.get", { project_id: project!.id, id });
  const isImg = a.data?.versions?.[0]?.mime.startsWith("image/") && a.data.versions[0].mime !== "image/svg+xml";
  const c = useRpc<{ data_url: string | null }>(isImg ? "artifacts.content" : null, { project_id: project!.id, id });
  if (a.error) return <span className="rounded border border-line px-2 py-1 text-[11px] text-muted">Attachment removed</span>;
  if (!a.data) return null;
  return isImg && c.data?.data_url ? (
    <button onClick={() => go("artifacts", id)} title={`${a.data.title}: open in Artifacts`}>
      <img src={c.data.data_url} alt={a.data.title} className="max-h-48 max-w-72 rounded-md border border-line object-contain" />
    </button>
  ) : (
    <button onClick={() => go("artifacts", id)} className="flex items-center gap-1.5 rounded-md border border-line bg-panel-2 px-2 py-1 text-xs hover:border-accent/50">
      <Paperclip size={12} className="text-muted" /> {a.data.title}
    </button>
  );
}

const MENTIONS = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "user", label: "You (the user)" },
];
const mentionedAgents = (text: string) => [...new Set([...text.matchAll(/(^|[^\w@])@(codex|claude)\b/gi)].map((m) => m[2].toLowerCase()))];

const readBase64 = (f: File) =>
  new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1] ?? "");
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });

/**
 * Message box: @mentions (typing @ suggests names; mentioning one agent addresses the message to it
 * when "To" is everyone), file attachments (button, drag & drop, or paste). Enter sends; Shift+Enter starts a new line.
 */
function Composer({ conv, replyTo, defaultTo = "", compact }: { conv: Conversation | null; replyTo?: string; defaultTo?: string; compact?: boolean }) {
  const { project, toast } = useApp();
  const act = useAction();
  const [body, setBody] = useState("");
  const [to, setTo] = useState(defaultTo);
  const [kind, setKind] = useState<MessageKind>("message");
  const [files, setFiles] = useState<{ id: string; name: string }[]>([]);
  const [uploading, setUploading] = useState(0);
  const [suggest, setSuggest] = useState<{ q: string; i: number } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const closed = conv?.status === "closed";

  const attach = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      if (f.size > 10 * 1024 * 1024) {
        toast(`${f.name} is over 10 MB`, "error");
        continue;
      }
      setUploading((n) => n + 1);
      const r = await act(async () => rpc<{ id: string }>("messages.attach", { project_id: project!.id, filename: f.name || "pasted.png", data_base64: await readBase64(f) }));
      setUploading((n) => n - 1);
      if (r) setFiles((x) => [...x, { id: r.id, name: f.name || "pasted image" }]);
    }
  };

  const send = async () => {
    if ((!body.trim() && !files.length) || uploading || closed) return;
    const mentioned = mentionedAgents(body);
    const recipient = to || (mentioned.length === 1 ? mentioned[0] : null);
    const r = await act(() =>
      rpc("messages.send", {
        project_id: project!.id,
        conversation_id: conv?.id,
        recipient,
        kind,
        body: body.trim() || "(attachment)",
        reply_to: replyTo,
        attachments: files.map((f) => f.id),
      }),
    );
    if (r) {
      setBody("");
      setFiles([]);
      setSuggest(null);
    }
  };

  const onType = (v: string) => {
    setBody(v);
    const caret = box.current?.selectionStart ?? v.length;
    const m = /(^|\s)@(\w*)$/.exec(v.slice(0, caret));
    setSuggest(m ? { q: m[2].toLowerCase(), i: 0 } : null);
  };
  const options = suggest ? MENTIONS.filter((o) => o.id.startsWith(suggest.q) || o.label.toLowerCase().startsWith(suggest.q)) : [];
  const pick = (id: string) => {
    const el = box.current;
    const caret = el?.selectionStart ?? body.length;
    const before = body.slice(0, caret).replace(/@(\w*)$/, `@${id} `);
    const next = before + body.slice(caret);
    setBody(next);
    setSuggest(null);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(before.length, before.length);
    });
  };
  const autoTo = !to && mentionedAgents(body).length === 1 ? mentionedAgents(body)[0] : null;

  return (
    <div
      className={cn("border-t border-line", compact ? "p-2" : "p-3")}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files.length) attach(e.dataTransfer.files);
      }}
    >
      {!compact && (
        <div className="mb-2 flex gap-2">
          <Select className="w-40" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">To: everyone</option><option value="codex">To: Codex</option><option value="claude">To: Claude</option>
          </Select>
          <Select className="w-44" value={kind} onChange={(e) => setKind(e.target.value as MessageKind)}>{MESSAGE_KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</Select>
          <span className="self-center text-[11px] text-muted">
            {autoTo ? <>Goes to <b>{NAMES[autoTo]}</b> (mentioned)</> : "Type @ to mention · drop or paste files · Markdown works"}
          </span>
        </div>
      )}
      {(files.length > 0 || uploading > 0) && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {files.map((f) => (
            <span key={f.id} className="flex items-center gap-1 rounded-md border border-line bg-panel-2 px-2 py-0.5 text-xs">
              <Paperclip size={11} /> {f.name}
              <button className="text-muted hover:text-fg" onClick={() => setFiles((x) => x.filter((y) => y.id !== f.id))}><X size={11} /></button>
            </span>
          ))}
          {uploading > 0 && <span className="text-xs text-muted">Attaching…</span>}
        </div>
      )}
      <div className="relative flex gap-2">
        {suggest && options.length > 0 && (
          <div className="absolute bottom-full left-0 z-20 mb-1 w-56 overflow-hidden rounded-md border border-line bg-panel shadow-lg">
            {options.map((o, i) => (
              <button key={o.id} onMouseDown={(e) => (e.preventDefault(), pick(o.id))} className={cn("flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs", i === suggest.i ? "bg-hover" : "hover:bg-hover/60")}>
                <Avatar who={o.id} /> <span>@{o.id}</span> <span className="text-muted">{o.label}</span>
              </button>
            ))}
          </div>
        )}
        <Button variant="ghost" className="h-auto" title="Attach files (up to 10 MB each)" onClick={() => picker.current?.click()} disabled={closed}><Paperclip size={14} /></Button>
        <input ref={picker} type="file" multiple className="hidden" onChange={(e) => (e.target.files && attach(e.target.files), (e.target.value = ""))} />
        <Textarea
          ref={box}
          className={compact ? "min-h-10" : "min-h-12"}
          placeholder={replyTo ? "Reply in thread… (Enter to send, Shift+Enter for a new line)" : "Write a message… (Enter to send, Shift+Enter for a new line)"}
          value={body}
          onChange={(e) => onType(e.target.value)}
          onPaste={(e) => {
            const fs = Array.from(e.clipboardData.files);
            if (fs.length) {
              e.preventDefault();
              attach(fs);
            }
          }}
          onKeyDown={(e) => {
            if (suggest && options.length) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setSuggest({ ...suggest, i: (suggest.i + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length });
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pick(options[suggest.i].id);
                return;
              }
              if (e.key === "Escape") return setSuggest(null);
            }
            // Enter sends; Shift+Enter is a new line. (Not while an IME is composing text.)
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          disabled={closed}
        />
        <Button variant="primary" className="h-auto" onClick={send} disabled={(!body.trim() && !files.length) || uploading > 0 || closed}><Send size={14} /></Button>
      </div>
    </div>
  );
}

function MessageRow({ m, prev, onRef, onThread, inThread }: { m: Message; prev?: Message; onRef: OnRef; onThread?: (id: string) => void; inThread?: boolean }) {
  const { project } = useApp();
  const me = useMe();
  const act = useAction();
  if (m.sender === "system") return <div className="py-1"><SystemBanner m={m} onRef={onRef} /></div>;
  // Messages from the same sender within 5 minutes are grouped under one header.
  const grouped = !!prev && prev.sender === m.sender && (prev.sender_name ?? "") === (m.sender_name ?? "") && prev.recipient === m.recipient && Date.parse(m.created_at) - Date.parse(prev.created_at) < 5 * 60_000 && m.kind === "message" && prev.kind === "message" && !(prev.reply_count ?? 0);
  const meta = (m.metadata ?? {}) as any;
  const taskId = TASK_KINDS.has(m.kind) ? (meta.task_id as string | undefined) : undefined;
  const files: string[] = Array.isArray(meta.attachments) ? meta.attachments : [];
  return (
    <div className={cn("group flex gap-3 rounded-md px-2 hover:bg-hover/30", grouped ? "py-0.5" : "mt-2 py-1.5")}>
      <div className="w-8 shrink-0">{!grouped && (m.sender === "user" ? <MyAvatar /> : <Avatar who={m.sender} name={m.sender_name} />)}</div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
            <span className={cn("text-[13px] font-semibold", m.sender === "claude" ? "text-[var(--claude)]" : m.sender === "codex" ? "text-[var(--codex)]" : "text-fg")}>{m.sender === "user" ? me.name : m.sender_name ?? NAMES[m.sender] ?? m.sender}</span>
            {m.recipient && <span>→ {(m.recipient as string) === "user" ? me.name : NAMES[m.recipient] ?? m.recipient}</span>}
            {m.kind !== "message" && <Badge tone="purple">{label(m.kind)}</Badge>}
            <span>{fmtTime(m.created_at)}</span>
            {meta.model && (
              <span className="rounded border border-line px-1 font-mono text-[10px]" title="The model the agent's CLI reported using for the run that sent this">
                {meta.model}{meta.effort ? ` · ${meta.effort}` : ""}
              </span>
            )}
          </div>
        )}
        {!(m.body === "(attachment)" && files.length) && <Markdown text={m.body} onRef={onRef} className="text-[13px] leading-relaxed" />}
        {files.length > 0 && <Attachments ids={files} />}
        {taskId && <TaskChip taskId={taskId} />}
        <ReadReceipt m={m} />
        {!inThread && (m.reply_count ?? 0) > 0 && onThread && (
          <button onClick={() => onThread(m.id)} className="mt-1 flex items-center gap-1 text-xs font-medium text-accent hover:underline">
            <MessagesSquare size={12} /> {m.reply_count} {m.reply_count === 1 ? "reply" : "replies"}
          </button>
        )}
      </div>
      <div className="mt-1 flex h-6 gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
        {!inThread && onThread && (
          <button title="Reply in thread" className="rounded p-1 text-muted hover:bg-hover hover:text-fg" onClick={() => onThread(m.id)}><Reply size={13} /></button>
        )}
        <button
          title="Delete message"
          className="rounded p-1 text-muted hover:bg-hover hover:text-red-400"
          onClick={async () => (await ask("Delete this message? This can't be undone.")) && act(() => rpc("messages.delete", { project_id: project!.id, id: m.id }))}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

/**
 * "Read by Claude · Codex": which agents have read a message meant for them (shown once one has).
 * A message from an agent shows whether the other agent read it.
 */
function ReadReceipt({ m }: { m: Message }) {
  const agents = ["claude", "codex"].filter((a) => a !== m.sender && (m.recipient === null || m.recipient === a));
  const read = agents.filter((a) => (m.read_by ?? []).includes(a as any));
  if (!agents.length) return null;
  const waiting = agents.filter((a) => !read.includes(a));
  return (
    <div className="mt-0.5 text-[10.5px] text-muted" title={waiting.length ? `Not read yet by ${waiting.map((a) => NAMES[a]).join(" and ")}` : undefined}>
      {read.length ? <>✓ Read by {read.map((a) => NAMES[a]).join(" · ")}</> : <>Sent · not read yet</>}
    </div>
  );
}

function ThreadPanel({ id, conv, onClose, onRef }: { id: string; conv: Conversation | null; onClose: () => void; onRef: OnRef }) {
  const { project } = useApp();
  const t = useRpc<Message[]>("messages.thread", { project_id: project!.id, id }, ["messages"]);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [t.data?.length]);
  const root = t.data?.[0];
  const firstAgent = t.data?.find((m) => m.sender === "codex" || m.sender === "claude")?.sender ?? "";
  return (
    <div className="flex h-full flex-col border-l border-line">
      <div className="flex h-11 items-center gap-2 border-b border-line px-3">
        <MessagesSquare size={14} className="text-muted" />
        <span className="font-semibold">Thread</span>
        <span className="text-xs text-muted">{(t.data?.length ?? 1) - 1} {(t.data?.length ?? 1) - 1 === 1 ? "reply" : "replies"}</span>
        <div className="flex-1" />
        <button className="text-muted hover:text-fg" onClick={onClose} title="Close thread"><X size={15} /></button>
      </div>
      <div className="flex-1 overflow-auto px-2 py-2">
        {t.error && <p className="p-3 text-xs text-muted">{t.error}</p>}
        {t.data?.map((m, i) => (
          <div key={m.id}>
            <MessageRow m={m} prev={i > 1 ? t.data![i - 1] : undefined} onRef={onRef} inThread />
            {i === 0 && t.data!.length > 1 && <div className="mx-2 my-2 border-t border-line" />}
          </div>
        ))}
        <div ref={end} />
      </div>
      {root && <Composer key={root.id} conv={conv} replyTo={root.id} defaultTo={firstAgent} compact />}
    </div>
  );
}

function Thread({ conv }: { conv: Conversation | null }) {
  const { project, go } = useApp();
  const act = useAction();
  const msgs = useRpc<Message[]>(conv ? "messages.list" : null, { project_id: project!.id, conversation_id: conv?.id }, ["messages"]);
  const [find, setFind] = useState<string | null>(null);
  const [thread, setThread] = useState<string | null>(null);
  const [hideActivity, setHideActivity] = useState(() => localStorage.getItem("brimtail.chat.hideActivity") === "1");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (find === null) end.current?.scrollIntoView({ block: "end" });
    if (conv && msgs.data?.some((m) => m.sender !== "user" && !m.read_by.includes("user"))) rpc("conversations.read", { project_id: project!.id, id: conv.id });
  }, [msgs.data?.length]);

  const onRef: OnRef = (k, id) => (k === "task" ? go("tasks", id) : k === "memory" ? go("memory", id) : k === "artifact" ? go("artifacts", id) : go("team"));

  let list = (msgs.data ?? []).filter((m) => !m.reply_to && !(m.sender === "system" && (m.metadata as any)?.repeats_activity)); // replies live in their thread; a line already shown isn't repeated
  if (hideActivity) list = list.filter((m) => !(m.sender === "system" && (m.metadata as any)?.activity));
  if (find?.trim()) {
    const words = find.toLowerCase().split(/\s+/).filter(Boolean);
    const all = msgs.data ?? [];
    // A reply that matches shows its thread's first message.
    const hit = new Set(all.filter((m) => words.every((w) => m.body.toLowerCase().includes(w) || m.sender.includes(w) || !!m.sender_name?.toLowerCase().includes(w))).map((m) => m.reply_to ?? m.id));
    list = list.filter((m) => hit.has(m.id));
  }

  return (
    <div className="flex h-full">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 items-center gap-3 border-b border-line px-4">
          <span className="font-semibold">{conv?.title ?? "General"}</span>
          {conv && <span className="text-xs text-muted">{conv.turn_count}/{conv.max_turns} agent turns</span>}
          <div className="flex-1" />
          <PauseControl />
          {find === null ? (
            <Button size="sm" variant="ghost" onClick={() => setFind("")} title="Search this conversation"><Search size={13} /></Button>
          ) : (
            <div className="relative w-56">
              <Search size={12} className="absolute left-2 top-2 text-muted" />
              <Input autoFocus className="h-7 pl-6 text-xs" placeholder="Search messages…" value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setFind(null)} />
              <button className="absolute right-1.5 top-1.5 text-muted hover:text-fg" onClick={() => setFind(null)}><X size={13} /></button>
            </div>
          )}
          <Button
            size="sm"
            variant="ghost"
            title="Show or hide the short 'agent did X' lines"
            onClick={() => {
              setHideActivity(!hideActivity);
              localStorage.setItem("brimtail.chat.hideActivity", hideActivity ? "0" : "1");
            }}
          >
            {hideActivity ? "Show activity" : "Hide activity"}
          </Button>
          {conv?.status === "limit_reached" && (
            <Button size="sm" variant="primary" onClick={() => act(() => rpc("conversations.update", { project_id: project!.id, id: conv.id, patch: { max_turns: conv.max_turns + 20 } }), "Limit raised by 20 turns")}>Allow 20 more turns</Button>
          )}
          {conv && conv.status !== "closed" && <Button size="sm" variant="ghost" onClick={() => act(() => rpc("conversations.update", { project_id: project!.id, id: conv.id, patch: { status: "closed" } }))}>Close</Button>}
          {conv?.status === "closed" && <Button size="sm" variant="ghost" onClick={() => act(() => rpc("conversations.update", { project_id: project!.id, id: conv.id, patch: { status: "open" } }))}>Reopen</Button>}
        </div>
        <div className="flex-1 overflow-auto px-4 py-3">
          {(!conv || (msgs.data ?? []).length === 0) && <Empty title="No messages yet">Messages between you, Codex and Claude in this project are stored here. Agents read theirs with agent_read_inbox once connected.</Empty>}
          {find?.trim() && list.length === 0 && <Empty title="No matches">Nothing in this conversation matches "{find}".</Empty>}
          {list.map((m, i) => <MessageRow key={m.id} m={m} prev={list[i - 1]} onRef={onRef} onThread={setThread} />)}
          <div ref={end} />
        </div>
        <Composer conv={conv} />
      </div>
      {thread && (
        <div className="w-[38%] min-w-80 max-w-[560px] shrink-0">
          <ThreadPanel key={thread} id={thread} conv={conv} onClose={() => setThread(null)} onRef={onRef} />
        </div>
      )}
    </div>
  );
}

/**
 * Pause both agents cleanly (they finish the step they're on and save a checkpoint), change what you
 * need (for example the handoff point), then Resume: each run starts with fresh usage and settings.
 */
function PauseControl() {
  const { project } = useApp();
  const act = useAction();
  const st = useRpc<ManagedState>(project ? "managed.get" : null, { project_id: project?.id }, ["managed", "halt"]);
  const d = st.data;
  if (!project || !d || !d.settings.enabled) return null;
  const busy: string[] = (["claude", "codex"] as const).filter((a) => d.agents[a].running).map((a): string => (a === "claude" ? "Claude" : "Codex")).concat(d.workers.map((w) => w.name));
  if (d.stopped_at && !d.paused_at)
    return <Badge tone="red"><span title="You used Emergency stop. Send a message to continue: the agents only start again when you tell them to.">Stopped by you</span></Badge>;
  if (!d.paused_at)
    return (
      <Button
        size="sm"
        variant="outline"
        title="Stop both agents cleanly: they finish the step they're on and save a checkpoint. Nothing new starts until you press Resume."
        onClick={() => act(() => rpc("managed.pause", { project_id: project.id }), busy.length ? "Pausing: the agents finish their step and save a checkpoint" : "Paused")}
      >
        <Pause size={13} /> Pause agents
      </Button>
    );
  return (
    <>
      <Badge tone="yellow">{busy.length ? `Pausing: ${busy.join(" and ")} finishing ${busy.length > 1 ? "their step" : "its step"}…` : d.paused_reason ? `Paused (${d.paused_reason})` : `Paused ${fmtTime(d.paused_at)}`}</Badge>
      <Button
        size="sm"
        variant="primary"
        title="Wake the agents again. Each run starts with fresh usage numbers and your current settings (like the handoff point)."
        onClick={() => act(() => rpc("managed.resume", { project_id: project.id }), "Resumed")}
      >
        <Play size={13} /> Resume
      </Button>
    </>
  );
}
