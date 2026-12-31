// "Connect existing chat": pick it, see what's in it, get the files, connect the chat itself.
import { useEffect, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import type { Project } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime } from "../lib/hooks";
import { appName, filterChats, isBusy, many, progressText, sizeLabel, type Chat, type Preview, type Round } from "../lib/chatImport";
import { Bar, ConnectStep, FilesStep, PictureQuestion, Pictures, useLinks, useStep } from "./ConnectedChats";
import { Button, cn, Input, Modal } from "./ui";

const STEPS = ["Pick a chat", "What's in it", "Files", "Connect"];

export function ConnectChat({ project, onClose }: { project: Project; onClose: () => void }) {
  const [at, setAt] = useState(0);
  const [chats, setChats] = useState<Chat[]>();
  const [query, setQuery] = useState("");
  const [chat, setChat] = useState<Chat>();
  const [preview, setPreview] = useState<Preview>();
  const [cost, setCost] = useState<{ parts: number; tokens: number }>();
  const [write, setWrite] = useState(true);
  const [left, setLeft] = useState<string[]>([]);
  const [looked, setLooked] = useState<boolean | null>(null);
  const [looking, setLooking] = useState(false);
  const [round, setRound] = useState<Round>();
  const step = useStep();
  const links = useLinks(project.id);
  const link = links.data?.find((l) => l.id === round?.link_id);
  const call = <T,>(m: string, p = {}) => rpc<T>(m, { project_id: project.id, ...p });
  const load = () => step.act("Finding your chats…", async () => setChats(await call("chats.list")));
  useEffect(() => void load(), []);

  const pick = (c: Chat) => step.act(`Reading "${c.name}"… A big chat takes a few seconds.`, async () => {
    const p = await call<Preview>("chats.preview", { id: c.id });
    setCost(await call("notes.estimate", { chars: p.chars, source: c.source }));
    setChat(c);
    setPreview(p);
    setLeft([]);
    setLooked(null);
    setAt(1);
  });
  const start = () => step.act("Starting…", async () => {
    setRound(await call<Round>("imports.start", { preview_id: preview!.id, images: preview!.images.filter((k) => !left.includes(k)), write_notes: write }));
    await links.reload();
    setAt(2);
  });
  const shown = filterChats(chats ?? [], query, fmtTime);
  const app = chat ? appName(chat.source) : "";

  return (
    <Modal open wide onClose={onClose} title={`Connect existing chat to ${project.name}`}>
      <ol className="flex justify-center gap-4 pb-1 text-xs">
        {STEPS.map((label, i) => (
          <li key={label} aria-current={at === i ? "step" : undefined} className={cn("flex items-center gap-1.5", at === i ? "font-semibold" : "text-muted")}>
            <span className={cn("grid h-5 w-5 place-items-center rounded-full border border-line", i <= at && "border-accent bg-accent text-white")}>{i < at ? <Check size={11} /> : i + 1}</span>{label}
          </li>
        ))}
      </ol>
      {step.view}
      {link && at > 1 && (
        <div className="space-y-1.5 rounded-md border border-line bg-panel-2 px-3 py-2">
          <p className="text-xs">{progressText(link)}{isBusy(link) ? ". You can close this window, it goes on by itself." : ""}</p>
          {link.round?.status !== "done" ? <Bar value={link.round?.completed ?? 0} max={link.round?.total ?? 1} /> : link.notes && link.notes.total > 0 && <Bar value={link.notes.completed} max={link.notes.total} />}
        </div>
      )}

      {at === 0 && (
        <>
          <Input autoFocus aria-label="Search chats" placeholder="Search by name, folder or date" value={query} onChange={(e) => setQuery(e.target.value)} />
          {chats && !shown.length && <p className="text-muted">{query ? "No chats match this search." : "No Claude or Codex chats found on this PC."}</p>}
          {!chats && !step.busy && <Button onClick={load}>Try again</Button>}
          <div className="divide-y divide-line">
            {shown.map((c) => (
              <button key={c.id} disabled={step.busy || !!c.link_id} className="flex w-full items-center gap-3 rounded-md p-2.5 text-left hover:bg-hover disabled:opacity-60" onClick={() => pick(c)}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{c.name}</span>
                  <span className="block truncate text-xs text-muted" title={c.folder}>{appName(c.source)} · {c.folder || "Unknown folder"}</span>
                </span>
                <span className="shrink-0 text-right text-xs text-muted">{fmtTime(c.updatedAt)}<br />{sizeLabel(c.bytes)}</span>
                {c.link_id ? <span className="shrink-0 text-xs text-muted">Already here</span> : <ChevronRight size={15} className="shrink-0" />}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">For this list Brimtail reads only the start and end of each chat. Only the one you pick is opened in full. Chats Brimtail started itself aren't shown.</p>
        </>
      )}

      {at === 1 && preview && (looking ? (
        <Pictures images={preview.images} left={left} setLeft={setLeft} onDone={() => setLooking(false)} load={(image) => call("chats.image", { preview_id: preview.id, image })} />
      ) : (
        <>
          <h3 className="text-base font-semibold">{preview.title}</h3>
          <p>{many(preview.messages, "message")}, {many(preview.images.length, "picture")}{preview.files ? `, ${many(preview.files, "file")} worked on` : ""}.</p>
          <p className="text-xs text-muted">Everything you and {app} said goes in. Left out: command output, inner thinking and app noise{preview.redacted ? `, and ${many(preview.redacted, "possible password or key", "possible passwords or keys")}` : ""}. Brimtail finds most passwords, but can miss one.</p>
          {preview.images.length > 0 && <PictureQuestion n={preview.images.length} left={left.length} looked={looked} onLook={() => { setLooked(true); setLooking(true); }} onAll={() => { setLooked(false); setLeft([]); }} />}
          <label className="flex items-start gap-2 rounded-md border border-line bg-panel-2 p-3">
            <input type="checkbox" className="mt-1" checked={write} onChange={(e) => setWrite(e.target.checked)} />
            <span>
              <span className="block font-medium">Let {app} write the memories</span>
              <span className="block text-xs text-muted">{app} reads the whole chat once and writes down everything worth keeping. Later updates only read what's new.
                {cost && ` About ${cost.tokens.toLocaleString()} tokens in ${many(cost.parts, "part")}. This is only an estimate and may be off.`} You can pause it any time, and it waits when your usage runs out.</span>
            </span>
          </label>
          <p className="text-xs text-muted">Nothing is saved yet. Your real {app} chat is never changed.</p>
          <div className="flex justify-end gap-2">
            <Button disabled={step.busy} onClick={() => { setAt(0); setPreview(undefined); }}>Back</Button>
            <Button variant="primary" disabled={step.busy || !preview.messages || (preview.images.length > 0 && looked === null)} onClick={start}>Import this chat</Button>
          </div>
        </>
      ))}

      {at === 2 && round && <FilesStep project={project} id={round.link_id} onDone={() => setAt(3)} />}
      {at === 3 && round && (
        <>
          <ConnectStep project={project} id={round.link_id} />
          <div className="flex justify-end"><Button onClick={onClose}>{link?.connection.state === "connected" ? "Done" : "Not now, just import"}</Button></div>
        </>
      )}
    </Modal>
  );
}
