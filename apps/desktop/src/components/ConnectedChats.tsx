// The chats connected to a project: how far they are, update, read, copy files, connect, delete.
import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, MessageSquareText, Plug, RefreshCw, Trash2, Undo2 } from "lucide-react";
import type { Project } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { fmtTime, useApp, useRpc } from "../lib/hooks";
import { appName, isBusy, many, progressText, sizeLabel, type Command, type Connection, type CopyState, type Entry, type LinkInfo, type Preview, type Scan } from "../lib/chatImport";
import { ask, Badge, Button, Card, cn, Input, Modal, Textarea } from "./ui";

/** Runs something, shows that it's busy, and what went wrong. */
export function useStep() {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };
  const view = (
    <>
      {busy && <p role="status" className="text-muted">{busy}</p>}
      {error && <p role="alert" className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-red-400">{error}</p>}
    </>
  );
  return { busy: !!busy, act, view, setError };
}

export function Bar({ value, max }: { value: number; max: number }) {
  return (
    <div role="progressbar" aria-valuenow={value} aria-valuemax={max} className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
      <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${max ? Math.round((value / max) * 100) : 0}%` }} />
    </div>
  );
}

export function CopyText({ text, label = "Copy" }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <Button size="sm" onClick={() => navigator.clipboard.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1500); })}>
      {ok ? <Check size={13} /> : <Copy size={13} />} {ok ? "Copied" : label}
    </Button>
  );
}

/** What you can say in a connected chat, each with a copy button. */
export function Commands() {
  const list = useRpc<Command[]>("links.commands");
  return (
    <div className="space-y-1.5">
      {(list.data ?? []).map((c) => (
        <div key={c.say} className="flex items-center gap-3 rounded-md border border-line bg-panel-2 px-3 py-2">
          <code className="shrink-0 font-semibold">{c.say}</code>
          <span className="flex-1 text-xs text-muted">{c.does}</span>
          <CopyText text={c.say} />
        </div>
      ))}
      <p className="text-xs text-muted">Type these in the connected Claude or Codex chat. Normal sentences work too, like "update the project with what we did".</p>
    </div>
  );
}

// ---------- pictures ----------

/** One picture at a time, with a way to leave it out. */
export function Pictures({ images, load, left, setLeft, onDone }: { images: string[]; load: (key: string) => Promise<string>; left: string[]; setLeft: (v: string[]) => void; onDone: () => void }) {
  const [at, setAt] = useState(0);
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  const key = images[at]!;
  const out = left.includes(key);
  useEffect(() => {
    let live = true;
    setSrc("");
    setError("");
    load(key).then((v) => live && setSrc(v), (e) => live && setError(e.message));
    return () => { live = false; };
  }, [key]);
  const go = (d: number) => setAt((i) => Math.min(images.length - 1, Math.max(0, i + d)));
  useEffect(() => {
    const h = (e: KeyboardEvent) => (e.key === "ArrowRight" ? go(1) : e.key === "ArrowLeft" ? go(-1) : undefined);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="font-semibold">Picture {at + 1} of {images.length}</span>
        <span className="text-xs text-muted">{left.length ? `${left.length} left out` : "All of them go in"}</span>
      </div>
      <div className="flex items-center gap-2">
        <Button size="icon" aria-label="Previous picture" disabled={at === 0} onClick={() => go(-1)}><ChevronLeft size={16} /></Button>
        <div className="grid h-[42vh] flex-1 place-items-center overflow-hidden rounded-md border border-line bg-panel-2">
          {error ? <p className="px-6 text-center text-muted">{error}</p> : src ? <img src={src} alt={`Picture ${at + 1} from the chat`} className={cn("max-h-full max-w-full object-contain", out && "opacity-25")} /> : <p className="text-muted">Opening…</p>}
        </div>
        <Button size="icon" aria-label="Next picture" disabled={at === images.length - 1} onClick={() => go(1)}><ChevronRight size={16} /></Button>
      </div>
      <div className="flex justify-between">
        <Button variant={out ? "default" : "danger"} onClick={() => setLeft(out ? left.filter((k) => k !== key) : [...left, key])}>{out ? "Put it back in" : "Leave this one out"}</Button>
        <Button variant="primary" onClick={onDone}>Done looking</Button>
      </div>
    </div>
  );
}

/** "This chat has N pictures. Do you want to look through them?" */
export function PictureQuestion({ n, left, looked, onLook, onAll }: { n: number; left: number; looked: boolean | null; onLook: () => void; onAll: () => void }) {
  return (
    <div className="space-y-2 rounded-md border border-line bg-panel-2 p-3">
      <p className="font-medium">There {n === 1 ? "is 1 picture" : `are ${n.toLocaleString()} pictures`}. Do you want to look through {n === 1 ? "it" : "them"}?</p>
      <p className="text-xs text-muted">Brimtail can't check pictures for passwords.</p>
      <div className="flex items-center gap-2">
        <Button variant={looked ? "primary" : "default"} onClick={onLook}>Yes, show me</Button>
        <Button variant={looked === false ? "primary" : "default"} onClick={onAll}>No, take them all</Button>
        {looked !== null && <span className="text-xs text-muted">{n - left} of {n} go in</span>}
      </div>
    </div>
  );
}

// ---------- files ----------

const WHY: Record<string, string> = {
  same: "This chat already works in the project's folder, so there is nothing to copy.",
  no_project_folder: "This project has no folder yet. Give it one on this page (Folder), then copy the files from Connected chats.",
  missing: "The folder this chat worked in is no longer on this PC, so there are no files to copy.",
  too_wide: "This chat was opened in a whole drive or your whole user folder, so Brimtail doesn't copy it. Move the files you need into the project folder yourself.",
};

export function FilesStep({ project, id, onDone }: { project: Project; id: string; onDone?: () => void }) {
  const [scan, setScan] = useState<Scan>();
  const [replace, setReplace] = useState<string[]>([]);
  const [state, setState] = useState<CopyState>();
  const step = useStep();
  const call = <T,>(m: string, p = {}) => rpc<T>(m, { project_id: project.id, id, ...p });
  const look = () => step.act("Looking at the files…", async () => {
    const st = await call<CopyState>("files.chat_status");
    setState(st);
    if (!st.running) setScan(await call<Scan>("files.chat_scan"));
  });
  useEffect(() => void look(), []);
  useEffect(() => {
    if (!state?.running) return;
    const t = setTimeout(async () => {
      try {
        const st = await call<CopyState>("files.chat_status");
        setState(st);
        if (!st.running) setScan(await call<Scan>("files.chat_scan"));
      } catch (e: any) {
        step.setError(e.message);
      }
    }, 500);
    return () => clearTimeout(t);
  }, [state]);
  const last = state?.last;
  const nothing = scan?.state === "ready" && !scan.added_count && !scan.changed_count;
  return (
    <div className="space-y-3">
      {step.view}
      {state?.running && (
        <>
          <p>Copying: {state.done} of {many(state.total, "file")}</p>
          <Bar value={state.done} max={state.total} />
          <Button onClick={() => step.act("Stopping…", async () => setState(await call("files.chat_stop")))}>Stop</Button>
        </>
      )}
      {!state?.running && last && (
        <div className="flex items-center gap-3 rounded-md border border-line bg-panel-2 px-3 py-2">
          <span className="flex-1">{last.status === "done" ? "Copied" : "Partly copied"}: {many(last.added, "new file")}{last.replaced ? `, ${last.replaced} replaced` : ""} ({sizeLabel(last.bytes)}), {fmtTime(last.created_at)}
            {!!state?.failed.length && <span className="block text-xs text-red-400" title={state.failed.join("\n")}>{many(state.failed.length, "file")} couldn't be copied (maybe open in a program): {state.failed.slice(0, 3).join(", ")}</span>}</span>
          <Button size="sm" onClick={async () => (await ask("Undo this copy? The copied files are taken out of the project's folder and replaced ones come back. Files you changed since then stay.")) && step.act("Undoing…", async () => {
            const r = await call<{ kept: string[] }>("files.chat_undo");
            await look();
            if (r.kept.length) step.setError(`Undone. ${many(r.kept.length, "file")} stayed because you changed them since: ${r.kept.slice(0, 5).join(", ")}`);
          })}><Undo2 size={13} /> Undo</Button>
        </div>
      )}
      {scan && scan.state !== "ready" && <p className="text-muted">{WHY[scan.state]}</p>}
      {!state?.running && scan?.state === "ready" && (
        <>
          <div className="space-y-0.5 text-xs text-muted">
            <p className="truncate" title={scan.from}>From: {scan.from}</p>
            <p className="truncate" title={scan.to ?? ""}>To: {scan.to}</p>
          </div>
          {nothing ? <p>{last ? "Nothing new in the chat's folder." : "The project's folder already has these files."}</p> : (
            <>
              <p className="font-medium">{many(scan.added_count, "new file")} to copy ({sizeLabel(scan.bytes)}).</p>
              <p className="text-xs text-muted">The chat's own folder isn't changed: it stays as your backup. Brimtail also saves the project's folder in the Time Machine first.</p>
              {scan.changed_count > 0 && (
                <div className="space-y-1 rounded-md border border-line bg-panel-2 p-3">
                  <p className="font-medium">{many(scan.changed_count, "file")} {scan.changed_count === 1 ? "is" : "are"} different in both folders.</p>
                  <p className="text-xs text-muted">The project keeps its own version. Tick a file to use the chat's version instead (the replaced one is kept, so you can undo it).</p>
                  <div className="flex gap-2 py-1"><Button size="sm" onClick={() => setReplace(scan.changed.map((f) => f.path))}>Tick all</Button><Button size="sm" onClick={() => setReplace([])}>Untick all</Button></div>
                  <div className="max-h-44 overflow-auto">
                    {scan.changed.map((f) => (
                      <label key={f.path} className="flex items-center gap-2 py-0.5">
                        <input type="checkbox" checked={replace.includes(f.path)} onChange={(e) => setReplace(e.target.checked ? [...replace, f.path] : replace.filter((p) => p !== f.path))} />
                        <span className="truncate" title={f.path}>{f.path}</span>
                        <span className="ml-auto shrink-0 text-xs text-muted">{f.newer_here ? "project's is newer" : "chat's is newer"}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {scan.left_out.length > 0 && <details className="text-xs text-muted"><summary className="cursor-pointer">{many(scan.left_out.length, "thing")} left out</summary><ul className="max-h-32 overflow-auto pl-4">{scan.left_out.map((f) => <li key={f}>{f}</li>)}</ul></details>}
              <Button variant="primary" disabled={step.busy || (!scan.added_count && !replace.length)} onClick={() => step.act("Saving a backup and starting…", async () => { setState(await call("files.chat_copy", { replace })); setReplace([]); })}>Copy the files</Button>
            </>
          )}
        </>
      )}
      {onDone && <div className="flex justify-end"><Button disabled={state?.running} onClick={onDone}>{scan?.state === "ready" && !nothing && !last ? "Skip, don't copy" : "Next"}</Button></div>}
    </div>
  );
}

// ---------- connecting ----------

export function ConnectStep({ project, id }: { project: Project; id: string }) {
  const [c, setC] = useState<Connection>();
  const step = useStep();
  const call = <T,>(m: string) => rpc<T>(m, { project_id: project.id, id });
  useEffect(() => void step.act("", async () => setC(await call("links.connection"))), []);
  useEffect(() => {
    if (!c || c.state === "none") return;
    const t = setTimeout(() => call<Connection>("links.connection").then(setC, () => {}), 2000);
    return () => clearTimeout(t);
  }, [c]);
  if (!c) return <div>{step.view}</div>;
  const app = appName(c.app);
  const made = c.state !== "none";
  const written = c.state === "waiting" || c.state === "connected";
  const other = c.project_folder && c.folder.toLowerCase() !== c.project_folder.toLowerCase();
  return (
    <div className="space-y-3">
      <p>Connect the {app} chat itself to this project? Then you can go on in {app} or in Brimtail, and both stay up to date.</p>
      {other && <p className="text-xs text-muted">All work goes in the project's folder: {c.project_folder}. The chat's first folder is your backup, and the chat is told never to change anything in it. {c.app === "claude" ? "Claude's edits and commands there are also refused, for every chat you open in that folder, until you disconnect. A script can still get around that." : "Brimtail can't block Codex there: Codex always lets a chat write in its own folder."}</p>}
      {written && c.backup_guarded === false && <p className="rounded-md border border-yellow-500/40 bg-yellow-500/10 px-3 py-2">This connection was made before Brimtail could protect the first folder. Close Claude and run the command below once more to switch that on.</p>}
      {step.view}
      <Num n={1} done={made} title="Make the connection">
        {!made && <Button variant="primary" disabled={step.busy} onClick={() => step.act("Making it…", async () => setC(await call("links.connect")))}>Connect this chat</Button>}
        {made && <p className="text-xs text-muted">Ready. The private key stays in Brimtail's own folder on this PC.</p>}
      </Num>
      {made && c.command && (
        <Num n={2} done={written} title={`Close ${app} completely, then run this`}>
          {!written && <p className="rounded-md border border-yellow-500/40 bg-yellow-500/10 px-3 py-2">Fully close {app} first (also by the clock: right-click its icon, then Quit). Else it can miss the change. Brimtail stays open.</p>}
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-line bg-panel-2 p-2 text-xs">{c.command}</pre>
          <div className="flex items-center gap-2">
            <Button variant={written ? "default" : "primary"} disabled={step.busy} onClick={() => step.act("Running the command…", async () => setC(await call("links.run_command")))}>{written ? "Run it again" : "Run it for me"}</Button>
            <CopyText text={c.command} label="Copy and run it myself" />
          </div>
          <p className="text-xs text-muted">It runs in PowerShell and adds the connection to the settings in the chat's folder ({c.folder}). Your own settings there stay, and Brimtail keeps a copy of them.</p>
        </Num>
      )}
      {written && (
        <Num n={c.command ? 3 : 2} done={c.state === "connected"} title={`Open ${app} again, open this chat and say: Brimtail check`}>
          {c.state === "connected"
            ? <p className="font-medium text-emerald-500">Connected.{c.last_activity_at ? ` Last seen ${fmtTime(c.last_activity_at)}.` : ""}</p>
            : <p className="text-muted">Waiting for the chat… This turns green by itself.{c.app === "claude" ? " If Claude asks whether it may use the Brimtail connection, say yes." : " Codex only uses the connection in folders you trust: if it asks about this folder, say yes."}</p>}
        </Num>
      )}
      {c.state === "connected" && <Commands />}
      {made && <div><Button size="sm" variant="ghost" disabled={step.busy} onClick={async () => (await ask(`Disconnect the ${app} chat? What was imported stays in Brimtail.`)) && step.act("Disconnecting…", async () => setC(await call("links.disconnect")))}>Disconnect</Button></div>}
    </div>
  );
}
function Num({ n, done, title, children }: { n: number; done: boolean; title: string; children: ReactNode }) {
  return (
    <section className="flex gap-3">
      <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full border border-line text-xs", done && "border-emerald-500 bg-emerald-500 text-white")}>{done ? <Check size={13} /> : n}</span>
      <div className="min-w-0 flex-1 space-y-2"><h3 className="pt-0.5 font-semibold">{title}</h3>{children}</div>
    </section>
  );
}

// ---------- reading ----------

function Reader({ project, link, onClose }: { project: Project; link: LinkInfo; onClose: () => void }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ ref: number; said_by: string; text: string }[] | null>(null);
  const [mark, setMark] = useState<number | null>(null);
  const step = useStep();
  const call = <T,>(m: string, p = {}) => rpc<T>(m, { project_id: project.id, id: link.id, ...p });
  const open = (p: object, add = false) => step.act("Opening…", async () => {
    const r = await call<{ entries: Entry[]; next: number | null }>("links.read", p);
    setEntries((e) => (add ? [...e, ...r.entries] : r.entries));
    setNext(r.next);
    setHits(null);
  });
  useEffect(() => void open({}), []);
  const search = () => (query.trim() ? step.act("Searching…", async () => setHits(await call("links.search", { query }))) : open({}));
  return (
    <Modal open wide onClose={onClose} title={link.name}>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void search(); }}>
        <Input autoFocus className="flex-1" placeholder="Search this chat" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Button type="submit">Search</Button>
        {(hits || mark) && <Button type="button" onClick={() => { setQuery(""); setMark(null); void open({}); }}>From the start</Button>}
      </form>
      {step.view}
      {hits && !hits.length && <p className="text-muted">Nothing found.</p>}
      {hits?.map((h) => (
        <button key={h.ref} className="block w-full rounded-md border border-line p-2 text-left hover:bg-hover" onClick={() => { setMark(h.ref); void open({ around: h.ref }); }}>
          <span className="text-xs text-muted">{who(h.said_by, link)}</span><span className="block">{h.text}</span>
        </button>
      ))}
      {!hits && entries.map((e) => (
        <article key={e.ref} className={cn("rounded-md border border-line p-2.5", e.kind === "user" ? "bg-accent/10" : "bg-panel-2", e.ref === mark && "border-accent")}>
          <div className="text-xs text-muted">{who(e.kind, link)}</div>
          {e.kind === "image" ? <SavedPicture project={project} id={e.text} /> : <div className="whitespace-pre-wrap break-words">{e.text}</div>}
        </article>
      ))}
      {!hits && next !== null && <Button disabled={step.busy} onClick={() => open({ after: next }, true)}>Show more</Button>}
    </Modal>
  );
}
const who = (kind: string, l: LinkInfo) => ({ user: "You", agent: appName(l.source), summary: "Summary", image: "Picture", file: "Worked on a file" })[kind] ?? kind;
function SavedPicture({ project, id }: { project: Project; id: string }) {
  const c = useRpc<{ data_url?: string }>("artifacts.content", { project_id: project.id, id });
  return c.data?.data_url ? <img src={c.data.data_url} alt="From the chat" className="max-h-72 object-contain" /> : <p className="text-muted">{c.error ? "This picture was removed." : "Opening…"}</p>;
}

// ---------- updating ----------

function UpdateModal({ project, link, onClose }: { project: Project; link: LinkInfo; onClose: () => void }) {
  const [found, setFound] = useState<Preview>();
  const [files, setFiles] = useState<Scan>();
  const [left, setLeft] = useState<string[]>([]);
  const [looked, setLooked] = useState<boolean | null>(null);
  const [view, setView] = useState<"main" | "pictures" | "files">("main");
  const step = useStep();
  const call = <T,>(m: string, p = {}) => rpc<T>(m, { project_id: project.id, id: link.id, ...p });
  useEffect(() => void step.act("Looking for what's new…", async () => {
    const [f, s] = await Promise.all([call<Preview>("links.check"), call<Scan>("files.chat_scan")]);
    setFound(f);
    setFiles(s);
  }), []);
  const newFiles = files?.state === "ready" ? files.added_count + files.changed_count : 0;
  const news = found ? found.messages + found.images.length : 0;
  return (
    <Modal open wide onClose={onClose} title={`Update from "${link.name}"`}>
      {step.view}
      {view === "pictures" && found && <Pictures images={found.images} left={left} setLeft={setLeft} onDone={() => setView("main")} load={(image) => call("chats.image", { preview_id: found.id, image })} />}
      {view === "files" && <FilesStep project={project} id={link.id} onDone={onClose} />}
      {view === "main" && found && (
        <>
          <p className="font-medium">{news || newFiles ? `Found since last time: ${[many(found.messages, "new message"), many(found.images.length, "picture"), many(newFiles, "new or changed file")].join(", ")}.` : "Nothing new since last time. Everything is up to date."}</p>
          {found.redacted > 0 && <p className="text-xs text-muted">{many(found.redacted, "possible password or key", "possible passwords or keys")} left out.</p>}
          {found.images.length > 0 && <PictureQuestion n={found.images.length} left={left.length} looked={looked} onLook={() => { setLooked(true); setView("pictures"); }} onAll={() => { setLooked(false); setLeft([]); }} />}
          {(news > 0 || newFiles > 0) && <p className="text-xs text-muted">Nothing is added until you say so, and you can take an update back.</p>}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>{news || newFiles ? "Not now" : "Close"}</Button>
            {news > 0 && <Button variant="primary" disabled={step.busy || (found.images.length > 0 && looked === null)} onClick={() => step.act("Adding…", async () => {
              await call("imports.start", { preview_id: found.id, images: found.images.filter((k) => !left.includes(k)) });
              if (newFiles) setView("files");
              else onClose();
            })}>Add them</Button>}
            {!news && newFiles > 0 && <Button variant="primary" onClick={() => setView("files")}>Look at the files</Button>}
          </div>
        </>
      )}
    </Modal>
  );
}

function StartPage({ project, link, onClose }: { project: Project; link: LinkInfo; onClose: () => void }) {
  const [text, setText] = useState(link.start_waiting ?? "");
  const step = useStep();
  return (
    <Modal open wide onClose={onClose} title="Start here" footer={
      <><Button onClick={onClose}>Later</Button><Button variant="primary" disabled={step.busy || !text.trim()} onClick={() => step.act("Saving…", async () => { await rpc("links.accept_start", { project_id: project.id, id: link.id, text }); onClose(); })}>Looks right, save it</Button></>}>
      <p>This is what the agents read first about "{link.name}". Fix anything that's wrong. The {many(link.memories, "memory", "memories")} from this chat {link.memories === 1 ? "is" : "are"} saved already, marked as not checked.</p>
      {step.view}
      <Textarea className="min-h-[42vh]" value={text} onChange={(e) => setText(e.target.value)} aria-label="Start here" />
    </Modal>
  );
}

// ---------- the card ----------

export function useLinks(projectId: string) {
  const links = useRpc<LinkInfo[]>("links.list", { project_id: projectId }, ["projects", "sessions"]);
  const busy = (links.data ?? []).some(isBusy);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(links.reload, 1500);
    return () => clearInterval(t);
  }, [busy, links.reload]);
  return links;
}

type Open = { what: "update" | "read" | "files" | "connect" | "start"; id: string } | null;

export function ConnectedChats({ project, onAdd }: { project: Project; onAdd: () => void }) {
  const links = useLinks(project.id);
  const { toast } = useApp();
  const [open, setOpen] = useState<Open>(null);
  const [help, setHelp] = useState(false);
  const close = () => { setOpen(null); void links.reload(); };
  const link = links.data?.find((l) => l.id === open?.id);
  const run = async (m: string, id: string, say?: (r: any) => string) => {
    try {
      const r = await rpc<any>(m, { project_id: project.id, id });
      if (say) toast(say(r), "success");
    } catch (e: any) {
      toast(e.message, "error");
    }
    void links.reload();
  };
  const gone = (r: any) => `Removed: ${many(r.memories, "memory", "memories")}, ${many(r.images, "picture")}.${r.restored ? ` ${many(r.restored, "memory", "memories")} put back as before.` : ""}${r.kept ? ` ${many(r.kept, "memory", "memories")} stayed because they were changed since.` : ""}`;
  return (
    <Card title="Connected chats" action={<div className="flex gap-2"><Button size="sm" onClick={() => setHelp(true)}>Chat commands</Button><Button size="sm" onClick={onAdd}><Plug size={13} /> Connect existing chat</Button></div>}>
      {links.error && <p className="text-red-400">{links.error}</p>}
      {links.data && !links.data.length && <p className="text-xs text-muted">Bring a Claude or Codex chat you already have into this project: what was said, the pictures, the files and everything worth remembering. It can stay connected, so both sides keep up to date.</p>}
      <div className="space-y-2">
        {(links.data ?? []).map((l) => {
          const r = l.round;
          const n = l.notes;
          const saving = r && r.status !== "done";
          const working = isBusy(l);
          return (
            <div key={l.id} className="space-y-2 rounded-md border border-line p-3">
              <div className="flex items-center gap-2">
                <Badge tone={l.source}>{appName(l.source)}</Badge>
                <span className="min-w-0 flex-1 truncate font-medium" title={l.folder}>{l.name}</span>
                <Badge tone={l.connection.state === "connected" ? "green" : l.connection.state === "none" ? "gray" : "yellow"}>{l.connection.state === "connected" ? "Chat connected" : l.connection.state === "none" ? "Imported" : "Not finished connecting"}</Badge>
              </div>
              <p className="text-xs text-muted">{progressText(l)}{l.synced_at && !working ? ` · last updated ${fmtTime(l.synced_at)}` : ""}</p>
              {saving ? <Bar value={r.completed} max={r.total} /> : n && n.status !== "none" && n.status !== "done" ? <Bar value={n.completed} max={n.total} /> : null}
              {l.copy.running && <p className="text-xs text-muted">Copying files: {l.copy.done} of {l.copy.total}</p>}
              {l.start_waiting && <button className="block w-full rounded-md border border-accent/50 bg-accent/10 px-3 py-2 text-left hover:bg-accent/20" onClick={() => setOpen({ what: "start", id: l.id })}>Look over the "Start here" page of this chat</button>}
              <div className="flex flex-wrap gap-2">
                {r?.status === "running" && <Button size="sm" onClick={() => run("imports.stop", r.id)}>Pause</Button>}
                {r && ["paused", "error"].includes(r.status) && <Button size="sm" variant="primary" onClick={() => run("imports.continue", r.id)}>Continue</Button>}
                {!saving && n?.status === "running" && <Button size="sm" onClick={() => run("notes.pause", r!.id)}>Pause</Button>}
                {!saving && r && n && ["none", "paused", "limit", "error"].includes(n.status) && <Button size="sm" variant="primary" onClick={() => run("notes.start", r.id)}>{n.status === "none" ? "Write the memories" : "Continue"}</Button>}
                {!saving && <Button size="sm" disabled={working} onClick={() => setOpen({ what: "update", id: l.id })}><RefreshCw size={13} /> Update</Button>}
                <Button size="sm" onClick={() => setOpen({ what: "read", id: l.id })}><MessageSquareText size={13} /> Open chat</Button>
                {l.folder_state !== "same" && <Button size="sm" onClick={() => setOpen({ what: "files", id: l.id })}>Files</Button>}
                <Button size="sm" onClick={() => setOpen({ what: "connect", id: l.id })}><Plug size={13} /> {l.connection.state === "connected" ? "Connection" : `Connect ${appName(l.source)}`}</Button>
                <span className="flex-1" />
                {l.updates > 0 && <Button size="sm" variant="ghost" onClick={async () => (await ask("Take back the last update? Its messages, pictures and memories are removed, and memories it changed go back to how they were. Copied files stay (undo those under Files).")) && run("links.undo", l.id, gone)}><Undo2 size={13} /> Undo last update</Button>}
                <Button size="sm" variant="ghost" onClick={async () => (await ask(`Delete "${l.name}" from Brimtail? This removes what it added to this project: its text, pictures and ${many(l.memories, "memory", "memories")}. Memories you changed since stay, and so do copied files. Your real ${appName(l.source)} chat isn't touched.${l.connection.state !== "none" ? " The chat is disconnected too." : ""}`)) && run("links.delete", l.id, gone)}><Trash2 size={13} /> Delete</Button>
              </div>
            </div>
          );
        })}
      </div>
      <Modal open={help} onClose={() => setHelp(false)} title="What you can say in a connected chat"><Commands /></Modal>
      {link && open?.what === "update" && <UpdateModal project={project} link={link} onClose={close} />}
      {link && open?.what === "read" && <Reader project={project} link={link} onClose={close} />}
      {link && open?.what === "start" && <StartPage project={project} link={link} onClose={close} />}
      <Modal open={!!link && open?.what === "files"} wide onClose={close} title="Files from this chat">{link && <FilesStep project={project} id={link.id} />}</Modal>
      <Modal open={!!link && open?.what === "connect"} wide onClose={close} title={`Connect "${link?.name}"`}>{link && <ConnectStep project={project} id={link.id} />}</Modal>
    </Card>
  );
}
