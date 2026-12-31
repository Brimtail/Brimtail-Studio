// What a new user sees first: a short setup (every page can be skipped), then a tour of the main pages.
// Settings can start both again.
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Check, FolderOpen, Lock } from "lucide-react";
import { NOTIFICATION_CATEGORIES, type AgentSetup, type Project, type Settings } from "@brimtail/shared-types";
import logo from "../assets/logo.png";
import { isTauri, pickFolder, rpc } from "../lib/api";
import { useAction, useApp, useRpc } from "../lib/hooks";
import { type CliJob, PKG } from "../lib/tools";
import { ProfileFields } from "./Profile";
import { SignInStatus, useAgentSetup } from "./SignIn";
import { Button, Field, Input, Tabs, Toggle, ask, cn } from "./ui";

function Page({ step, title, text, children, footer }: { step: number; title: string; text: ReactNode; children?: ReactNode; footer: ReactNode }) {
  return (
    <div className="fixed inset-0 z-40 overflow-auto bg-bg" role="dialog" aria-label="Set up Brimtail Studio">
      <div className="mx-auto flex min-h-full max-w-xl flex-col justify-center px-6 py-10">
        <div className="fade-in rounded-xl border border-line bg-panel p-7 shadow-2xl">
          <img src={logo} alt="" className="mb-4 h-14 w-14 object-contain" />
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1.5 text-[13px] text-muted">{text}</p>
          <div className="mt-5 space-y-4">{children}</div>
          <div className="mt-7 flex items-center gap-2">
            <div className="flex flex-1 items-center gap-1.5" aria-label={`Page ${step + 1} of 4`}>
              {[0, 1, 2, 3].map((i) => <span key={i} className={cn("h-1.5 rounded-full", i === step ? "w-5 bg-accent" : "w-1.5 bg-hover")} />)}
            </div>
            {footer}
          </div>
        </div>
      </div>
    </div>
  );
}

const Small = ({ children }: { children: ReactNode }) => <p className="text-xs leading-relaxed text-muted">{children}</p>;

export function FirstSetup({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const next = () => (step === 3 ? onDone() : setStep(step + 1));
  const back = step > 0 && <Button variant="ghost" onClick={() => setStep(step - 1)}>Back</Button>;
  const p = { step, next, back };
  return step === 0 ? <Welcome {...p} /> : step === 1 ? <Agents {...p} /> : step === 2 ? <Preferences {...p} /> : <FirstProject {...p} />;
}
interface Step { step: number; next: () => void; back: ReactNode }

function Welcome({ step, next }: Step) {
  const { settings, updateSettings } = useApp();
  const act = useAction();
  const [f, setF] = useState(settings?.profile ?? { name: "", picture: "" });
  const save = async () => {
    if (await act(async () => (await updateSettings({ profile: { ...f, name: f.name.trim() } }), true))) next();
  };
  return (
    <Page step={step} title="Welcome to Brimtail Studio" text="Claude Code and Codex, working on your projects together. What should we call you?" footer={<><Button variant="ghost" onClick={next}>Skip</Button><Button variant="primary" onClick={save}>Next</Button></>}>
      <ProfileFields f={f} setF={setF} hint="Optional. You can change both any time in Settings." />
      <div className="flex gap-2.5 rounded-md border border-line bg-panel-2 px-3 py-2.5">
        <Lock size={14} className="mt-0.5 shrink-0 text-accent" />
        <Small>Your name and picture stay on this PC. Brimtail doesn't upload them, and the AI agents don't see them.</Small>
      </div>
    </Page>
  );
}

function Agents({ step, next, back }: Step) {
  const act = useAction();
  const setup = useAgentSetup();
  const { found, checking, check, signIn } = setup;
  const job = useRpc<CliJob | null>("agents.cli_job", {}, ["integrations"]);
  const busy = !!job.data && !job.data.done;
  useEffect(() => {
    if (job.data?.done) void check();
  }, [job.data?.done]);
  const install = async (a: AgentSetup) => {
    const yes = await ask(`Install ${a.name}? This runs "npm install -g ${PKG[a.agent]}@latest": the official package from ${a.agent === "claude" ? "Anthropic" : "OpenAI"}, into your user folder. It's free to install and uses your own account. It downloads from the internet and can take a few minutes.`);
    if (yes) act(() => rpc("agents.cli_install", { agent: a.agent })).then(() => job.reload());
  };
  const ready = found.data?.some((a) => a.installed && a.signed_in);
  return (
    <Page step={step} title="Connect your AI agents" text="You need at least one. With both, they can plan together and check each other's work." footer={<>{back}<Button variant="ghost" disabled={checking || busy} onClick={check}>{checking ? "Checking…" : "Check again"}</Button><Button variant={ready ? "primary" : "default"} onClick={next}>{ready ? "Next" : "Skip for now"}</Button></>}>
      <div className="divide-y divide-line rounded-lg border border-line">
        {!found.data && <p className="p-4 text-xs text-muted">{found.error ?? "Looking for Claude Code and Codex…"}</p>}
        {found.data?.map((a) => {
          const mine = job.data?.agent === a.agent && job.data.action !== "uninstall" ? job.data : null;
          return (
            <div key={a.agent} className="p-3.5">
              <div className="flex items-center gap-3">
                <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full border", a.installed && a.signed_in ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-400" : "border-line text-muted")}>{a.installed && a.signed_in ? <Check size={13} /> : null}</span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{a.name}</div>
                  <div className="text-xs text-muted">
                    {mine && !mine.done ? "Installing… this can take a few minutes." : !a.installed ? "Not installed" : `Installed${a.version ? ` (${a.version})` : ""} · ${a.signed_in ? "signed in" : a.signed_in === false ? "not signed in" : "couldn't check the sign-in"}`}
                  </div>
                </div>
                {!a.installed ? <Button size="sm" variant="primary" disabled={busy} onClick={() => install(a)}>Install</Button> : !a.signed_in && <Button size="sm" variant="primary" onClick={() => signIn(a)}>Sign in</Button>}
              </div>
              <SignInStatus a={a} setup={setup} className="mt-2 pl-9 text-xs text-muted" />
              {mine && (!mine.done || !mine.ok) && <pre className="prose-pre mt-2 max-h-28 overflow-auto rounded-md border border-line bg-panel-2 p-2 font-mono text-[11px] text-muted">{mine.lines.slice(-12).join("\n")}</pre>}
            </div>
          );
        })}
      </div>
      <Small>Already use the Claude or Codex desktop app? You still need this small tool, because Brimtail uses it to start the agents. It works with your own account, and your desktop app stays as it is.</Small>
      <Small>Brimtail only checks whether each tool is installed and signed in. You sign in with the tool itself, so Brimtail never sees your password. You can do this later too, in Agent Monitor.</Small>
    </Page>
  );
}

function Preferences({ step, next, back }: Step) {
  const { settings: s, updateSettings } = useApp();
  const act = useAction();
  const set = (patch: Partial<Settings>) => void act(() => updateSettings(patch));
  if (!s) return null;
  const pops = NOTIFICATION_CATEGORIES.some((c) => s.notifications[c] !== false);
  return (
    <Page step={step} title="Your preferences" text="You can change all of this later in Settings." footer={<>{back}<Button variant="primary" onClick={next}>Next</Button></>}>
      <div>
        <Toggle checked={s.close_to_tray} onChange={(v) => set({ close_to_tray: v })} label="Keep Brimtail running when I close the window" />
        <p className="mt-1 pl-10 text-xs text-muted">It stays in the tray by the clock, so agents can keep working. Right-click it there to quit.</p>
      </div>
      <div>
        <Toggle checked={pops} onChange={(v) => set({ notifications: Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, v])) as Settings["notifications"] })} label="Show Windows notifications" />
        <p className="mt-1 pl-10 text-xs text-muted">For example when an agent needs you or finishes, and you're in another window.</p>
      </div>
      <div>
        <Toggle checked={s.check_updates} onChange={(v) => set({ check_updates: v })} label="Tell me when a new version is out" />
        <p className="mt-1 pl-10 text-xs text-muted">Brimtail looks at its own page on GitHub. It sends nothing from your projects or chats.</p>
      </div>
      <Field label="Look">
        <div><Tabs value={s.theme} onChange={(v) => set({ theme: v })} items={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} /></div>
      </Field>
    </Page>
  );
}

function FirstProject({ step, next, back }: Step) {
  const { projects, setProjectId } = useApp();
  const act = useAction();
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const pick = () => act(pickFolder).then((f) => f && setFolder(f));
  const create = async () => {
    setBusy(true);
    const p = await act(() => rpc<Project>("projects.create", { name: name.trim(), root_path: folder.trim() || null }), "Project created");
    setBusy(false);
    if (!p) return;
    setProjectId(p.id);
    next();
  };
  return (
    <Page step={step} title={projects.length ? "A new project" : "Your first project"} text="Everything belongs to a project: its chats, tasks and memories stay separate from your other projects." footer={<>{back}<Button variant="ghost" onClick={next}>I'll do it later</Button><Button variant="primary" disabled={!name.trim() || busy} onClick={create}>Create project</Button></>}>
      <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Project Brimtail" /></Field>
      <Field label="Folder" hint="Agents work in this folder, so pick one just for this project. You can also add it later.">
        <div className="flex gap-2">
          <Input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="C:\Users\you\Projects\my-app" />
          {isTauri() && <Button className="shrink-0" onClick={(e) => (e.preventDefault(), pick())}><FolderOpen size={14} /> Choose a folder</Button>}
        </div>
      </Field>
    </Page>
  );
}

/** What the tour points at: a page in the side menu, or the emergency stop. */
export const TOUR: { at: string; title: string; text: string }[] = [
  { at: "chat", title: "Agent Chat", text: "Tell your agents what you want here. They answer, plan and report back in the same place." },
  { at: "team", title: "Team", text: "Their plans, their reviews of each other's work, and the questions only you can answer." },
  { at: "tasks", title: "Task Manager", text: "What's being worked on, what's waiting and what's done." },
  { at: "memory", title: "Memory Vault", text: "What your agents learned about your project, so they don't forget it. You can add notes yourself too." },
  { at: "monitor", title: "Agent Monitor", text: "Turn on managed mode for a project here, and Brimtail starts the agents by itself when there's work." },
  { at: "usage", title: "Usage Monitor", text: "How much of your Claude and Codex usage is left, and when it resets." },
  { at: "timemachine", title: "Time Machine", text: "Go back to an earlier version of your project's files if something goes wrong." },
  { at: "stop", title: "Emergency stop", text: "Stops every agent right away. They stay stopped until you resume them." },
];

export function Tour({ step, setStep, onDone }: { step: number; setStep: (n: number) => void; onDone: () => void }) {
  const { project, go } = useApp();
  const stop = TOUR[step];
  const [box, setBox] = useState<DOMRect | null>(null);
  useLayoutEffect(() => {
    const look = () => {
      const el = stop && document.querySelector(`[data-tour="${stop.at}"]`);
      el?.scrollIntoView({ block: "nearest" });
      setBox(el?.getBoundingClientRect() ?? null);
    };
    look();
    const later = setTimeout(look, 200); // the side menu may still be opening
    window.addEventListener("resize", look);
    return () => (clearTimeout(later), window.removeEventListener("resize", look));
  }, [step]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDone();
      else if (e.key === "ArrowRight" && stop) setStep(step + 1);
      else if (e.key === "ArrowLeft" && step > 0) setStep(step - 1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [step]);
  const end = (page: string) => (onDone(), go(page));
  const beside = box && box.left < window.innerWidth / 2;
  const place = !box ? undefined : beside ? { left: box.right + 16, top: Math.max(12, Math.min(box.top - 12, window.innerHeight - 220)) } : { right: 16, top: box.bottom + 14 };
  return (
    <div className="fixed inset-0 z-40" role="dialog" aria-label="Tour of Brimtail Studio">
      {box ? <div className="pointer-events-none fixed rounded-lg ring-2 ring-accent transition-all duration-150" style={{ left: box.left - 4, top: box.top - 4, width: box.width + 8, height: box.height + 8, boxShadow: "0 0 0 9999px rgb(0 0 0 / .62)" }} /> : <div className="absolute inset-0 bg-black/60" />}
      <div className={cn("fade-in w-80 rounded-lg border border-line bg-panel p-4 shadow-2xl", box ? "fixed" : "absolute left-1/2 top-1/3 -translate-x-1/2")} style={place}>
        {stop ? (
          <>
            <div className="flex items-baseline justify-between gap-2"><h2 className="font-semibold">{stop.title}</h2><span className="text-[11px] text-muted">{step + 1} of {TOUR.length}</span></div>
            <p className="mt-1.5 text-[13px] text-muted">{stop.text}</p>
            <div className="mt-4 flex items-center gap-2">
              <Button size="sm" variant="ghost" className="mr-auto" onClick={onDone}>Skip tour</Button>
              {step > 0 && <Button size="sm" onClick={() => setStep(step - 1)}>Back</Button>}
              <Button size="sm" variant="primary" onClick={() => setStep(step + 1)}>Next</Button>
            </div>
          </>
        ) : (
          <>
            <h2 className="font-semibold">You're all set</h2>
            <p className="mt-1.5 text-[13px] text-muted">{project ? "Tell your agents what you want to make in Agent Chat." : "Make a project first, then tell your agents what you want in Agent Chat."} You can take this tour again from Settings.</p>
            <div className="mt-4 flex justify-end gap-2">
              <Button size="sm" onClick={onDone}>Close</Button>
              <Button size="sm" variant="primary" onClick={() => end(project ? "chat" : "projects")}>{project ? "Open Agent Chat" : "Go to Projects"}</Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
