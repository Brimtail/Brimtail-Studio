// Computer control: Codex asks before it uses an app on your screen (core: computer.ts).
import { useEffect, useState } from "react";
import { MousePointerClick, OctagonX } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Select, Toggle } from "./ui";

interface Request { id: string; project_id: string; project_name?: string; label: string; why: string }
interface AppChoice { exe: string; label: string; choice: "ask" | "allow" | "deny" }
interface State { requests: Request[]; using: { project_id: string; label: string } | null; settings?: { on: boolean; apps: AppChoice[] } }

/** The question, on whatever page you are, and a bar with Stop while it's in use. */
export function ComputerPopup() {
  const act = useAction();
  const st = useRpc<State>("computer.state", {}, ["computer", "halt"]);
  const [later, setLater] = useState<string[]>([]);
  const r = st.data?.requests.find((x) => !later.includes(x.id));
  const using = st.data?.using;
  // "In use" ends by itself after a while without clicks.
  useEffect(() => {
    if (!using) return;
    const t = setInterval(st.reload, 10_000);
    return () => clearInterval(t);
  }, [!!using]);
  const answer = (a: "once" | "project" | "deny") => act(() => rpc("computer.answer", { id: r!.id, answer: a })).then(st.reload);
  return (
    <>
      {using && (
        <div role="status" className="fixed left-1/2 top-2 z-[60] flex -translate-x-1/2 items-center gap-3 rounded-full border border-accent bg-panel px-4 py-1.5 text-[13px] shadow-2xl">
          <MousePointerClick size={15} className="animate-pulse text-accent" />
          <span>Codex is using <b>{using.label}</b></span>
          <Button size="sm" variant="danger" onClick={() => act(() => rpc("computer.stop", { project_id: using.project_id }), "Stopped. Codex can't use the screen now").then(st.reload)}><OctagonX size={13} /> Stop</Button>
        </div>
      )}
      {r && (
        <div className="fixed inset-0 z-[70] flex items-start justify-center bg-black/50 pt-[14vh]">
          <div role="alertdialog" aria-label={`Codex wants to use ${r.label}`} className="fade-in w-full max-w-lg rounded-lg border border-line bg-panel p-5 shadow-2xl">
            <div className="flex items-center gap-2 text-base font-semibold"><MousePointerClick size={18} className="text-accent" /> Codex wants to use {r.label}</div>
            <p className="mt-1 text-xs text-muted">Project: {r.project_name}</p>
            <div className="mt-3 rounded-md border border-line bg-panel-2 p-3 text-[13px]">
              <div className="text-[11px] text-muted">What it says it wants to do</div>
              <p className="whitespace-pre-wrap break-words">{r.why}</p>
            </div>
            <p className="mt-3 text-xs text-muted">It uses your real mouse and keyboard, only in {r.label}, and waits while you're using them. Pictures of {r.label}'s windows go to Codex. It never touches your browsers and never publishes or buys. Stop ends it at once.</p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={() => answer("once")}>Agree once</Button>
              <Button onClick={() => answer("project")}>Agree for this project</Button>
              <Button variant="ghost" className="text-red-400" onClick={() => answer("deny")}>Deny</Button>
              <Button variant="ghost" className="ml-auto" title="It stays open under Projects → Computer control" onClick={() => setLater([...later, r.id])}>Later</Button>
            </div>
            <p className="mt-2 text-[11px] text-muted">Once = 10 minutes at most, or until it's done. Deny = it doesn't ask again until you write to it. You can change this any time under Projects → Computer control.</p>
          </div>
        </div>
      )}
    </>
  );
}

/** Projects → Computer control: the switch and what you chose for each app. */
export function ComputerCard({ projectId }: { projectId: string }) {
  const act = useAction();
  const st = useRpc<State>("computer.state", { project_id: projectId }, ["computer", "projects"]);
  const c = st.data?.settings;
  if (!c) return null;
  const set = (patch: object, msg?: string) => act(() => rpc("computer.set", { project_id: projectId, ...patch }), msg).then(st.reload);
  const open = st.data!.requests.filter((r) => r.project_id === projectId);
  return (
    <Card title="Computer control" action={<Toggle checked={c.on} onChange={(on) => set({ on }, on ? "Codex may ask to use apps" : "Computer control is off for this project")} label={c.on ? "Codex may ask" : "Off"} />}>
      <p className="text-xs text-muted">
        Codex can press things in apps for you, such as Connect in Studio's Rojo panel. It asks first, for each app. Never your browsers, terminals, Windows settings, chat or password apps, and never publishing or buying.
      </p>
      {open.map((r) => (
        <div key={r.id} className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-accent/40 bg-accent/5 p-2.5 text-xs">
          <span className="min-w-0 flex-1"><b>Wants to use {r.label}:</b> {r.why}</span>
          <Button size="sm" variant="primary" onClick={() => act(() => rpc("computer.answer", { id: r.id, answer: "once" })).then(st.reload)}>Agree once</Button>
          <Button size="sm" onClick={() => act(() => rpc("computer.answer", { id: r.id, answer: "project" })).then(st.reload)}>For this project</Button>
          <Button size="sm" variant="ghost" onClick={() => act(() => rpc("computer.answer", { id: r.id, answer: "deny" })).then(st.reload)}>Deny</Button>
        </div>
      ))}
      {c.on && c.apps.length > 0 && (
        <div className="mt-3 divide-y divide-line rounded-md border border-line">
          {c.apps.map((a) => (
            <div key={a.exe} className="flex items-center gap-3 px-3 py-2 text-[13px]">
              <span className="flex-1">{a.label}</span>
              {a.choice === "allow" && <Badge tone="green">agreed</Badge>}
              <Select className="w-52" aria-label={`Choice for ${a.label}`} value={a.choice} onChange={(e) => set({ exe: a.exe, choice: e.target.value })}>
                <option value="ask">Ask me each time</option>
                <option value="allow">Agreed for this project</option>
                <option value="deny">Never</option>
              </Select>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
