import { NOTIFICATION_CATEGORIES, type AppUpdate } from "@brimtail/shared-types";
import { useState } from "react";
import { desktopNotify, rpc } from "../lib/api";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Tabs, Toggle, cn } from "../components/ui";
import { Credits } from "../components/Credits";
import { SearchAiCard } from "../components/SearchAiCard";
import { ThemeEditor } from "../components/ThemeEditor";
import { ProfileForm } from "../components/Profile";
import { accentFor } from "../lib/accent";
import { saveLimit } from "./ManagedPanel";

const ACCENTS = ["#8b7cf6", "#7c6cf0", "#60a5fa", "#34d399", "#f472b6", "#fb923c", "#f87171", "#a3a3a3"];

export default function SettingsPage() {
  const { settings: s, updateSettings, show } = useApp();
  const info = useRpc<any>("app.info");
  const update = useRpc<AppUpdate>("updates.get", {}, ["updates"]);
  const act = useAction();
  if (!s) return null;
  return (
    <div>
      <PageHeader title="Settings" />
      <div className="grid max-w-5xl grid-cols-2 gap-4 p-6">
        <Card title="Appearance">
          <div className="space-y-4">
            <Field label="Theme">
              <div><Tabs value={s.theme} onChange={(v) => updateSettings({ theme: v })} items={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} /></div>
            </Field>
            <Field label="Accent color">
              <div className="flex items-center gap-2">
                {ACCENTS.map((c) => (
                  <button key={c} aria-label={c} onClick={() => updateSettings({ accent: c })} className={cn("h-6 w-6 rounded-full border-2", s.accent === c ? "border-fg" : "border-transparent")} style={{ background: accentFor(c, s.theme) }} />
                ))}
                <input type="color" value={s.accent} onChange={(e) => updateSettings({ accent: e.target.value })} className="h-6 w-8 cursor-pointer bg-transparent" />
              </div>
            </Field>
          </div>
        </Card>
        <Card title="Your profile"><ProfileForm /></Card>
        <Card title="Theme colours">
          <ThemeEditor s={s} update={updateSettings} />
        </Card>
        <Card title="Agent safety">
          <div className="space-y-3">
            <Toggle checked={s.require_memory_review} onChange={(v) => updateSettings({ require_memory_review: v })} label="Agent-written memories need my review" />
            <label className="flex items-center gap-2 text-[13px]">
              <span className="w-20 shrink-0"><Select value={s.workers_per_agent ?? 1} onChange={(e) => updateSettings({ workers_per_agent: Number(e.target.value) })}>{[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}</Select></span>
              Most workers at a time for each AI (only in projects where Workers is on, in Agent Monitor)
            </label>
            <Toggle checked={!!s.close_to_tray} onChange={(v) => updateSettings({ close_to_tray: v })} label="Keep running in the system tray when I close the window (use the tray icon's Quit to exit)" />
            <div>
              <Toggle checked={s.block_secrets} onChange={(v) => updateSettings({ block_secrets: v })} label="Block passwords, API keys and tokens" />
              <p className="mt-1 pl-10 text-[11px] text-muted">
                Off: anything can be saved, including test passwords for your scripts. Remember that whatever an agent reads is sent to its AI company. On: text that looks like a credential is refused in memories, messages, tasks and handoffs.
              </p>
            </div>
            <Field label="Default agent turns per conversation" hint="Agents stop messaging once reached, protecting your subscription usage.">
              <Input type="number" min={1} max={500} defaultValue={s.default_max_turns} key={s.default_max_turns} onBlur={saveLimit(s.default_max_turns, 500, (v) => updateSettings({ default_max_turns: v }))} />
            </Field>
            <Field label="Execution time limit (minutes)" hint="Applies to managed processes and terminal commands.">
              <Input type="number" min={1} max={1440} defaultValue={s.agent_time_limit_minutes} key={s.agent_time_limit_minutes} onBlur={saveLimit(s.agent_time_limit_minutes, 1440, (v) => updateSettings({ agent_time_limit_minutes: v }))} />
            </Field>
          </div>
        </Card>
        <SearchAiCard />
        <Card title="Getting started">
          <p className="mb-3 text-xs text-muted">What you saw when you first opened Brimtail. Nothing you already set up is lost.</p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => show("setup")}>Run setup again</Button>
            <Button size="sm" onClick={() => show("tour")}>Take the tour again</Button>
          </div>
        </Card>
        <Card title="Notifications" className="col-span-2">
          <div className="grid grid-cols-3 gap-2.5">
            {NOTIFICATION_CATEGORIES.map((c) => (
              <Toggle key={c} checked={s.notifications[c] !== false} onChange={(v) => updateSettings({ notifications: { ...s.notifications, [c]: v } })} label={label(c)} />
            ))}
          </div>
          <div className="mt-3"><Button size="sm" onClick={() => act(() => desktopNotify("Notifications work", "This is how Brimtail Studio tells you something when you're in another window."), "Sent: look at the bottom right of your screen")}>Send a test notification</Button></div>
        </Card>
        <Backups />
        <Card title="Privacy and data" className="col-span-2">
          <ul className="list-disc space-y-1.5 pl-5 text-xs text-muted">
            <li>All studio data is stored locally in <span className="font-mono text-fg">{info.data?.data_dir ?? "…"}</span>, outside any project folder and repository.</li>
            <li>The studio reads your Codex or Claude chats only when you use Connect existing chat, and opens only the chat you pick. Nothing else from those apps is imported. Only sessions you authorize can read a project's memory.</li>
            <li>Local services listen on 127.0.0.1 only and require a per-launch secret.</li>
            <li>Storing data locally does not make AI processing offline: anything an agent reads is sent to that agent's provider (OpenAI or Anthropic) under their terms. Provider-side memory and personalization settings are managed in their own apps.</li>
            <li>Revoking a session blocks it immediately, but information it already read stays in that provider's conversation.</li>
          </ul>
          {update.data?.repo && (
            <div className="mt-3 flex items-center gap-3">
              <Toggle checked={s.check_updates} onChange={(v) => updateSettings({ check_updates: v })} label="Tell me when a new version of Brimtail Studio is on GitHub" />
              <Button size="sm" onClick={() => act(() => rpc<AppUpdate>("updates.check").then((u) => { if (!u.checked_at) throw new Error("GitHub couldn't be reached, or there's no release yet"); return u; }), "Checked")}>Check now</Button>
              <span className="text-[11px] text-muted">{update.data.available ? `Brimtail Studio ${update.data.latest} is out.` : update.data.checked_at ? "You have the newest version." : ""}</span>
            </div>
          )}
          <p className="mt-3 text-[11px] text-muted">Brimtail Studio {info.data?.version} · Node {info.data?.node} · SQLite {info.data?.sqlite}</p>
          <p className="mt-1 text-[11px] text-muted">Brimtail Studio is an independent project. It isn't made by, affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Roblox, Blender or any other company whose AI, app or service it works with. Product names and trademarks belong to their owners. AI agents can make mistakes, so check their work and keep backups.</p>
          <div className="mt-3"><Credits version={info.data?.version} /></div>
        </Card>
      </div>
    </div>
  );
}

type BackupFile = { name: string; kind: "auto" | "manual" | "before-restore" | "before-upgrade" | "before-import"; size: number; created_at: string };
const KIND: Record<BackupFile["kind"], string> = { auto: "Daily", manual: "Manual", "before-restore": "Before a restore", "before-upgrade": "Before an update", "before-import": "Before a chat import" };

/** Whole-database backups on this PC: one a day automatically, plus "Back up now"; restore applies on the next start. */
export function Backups() {
  const act = useAction();
  const b = useRpc<{ backups: BackupFile[]; pending_restore: string | null; folder: string }>("backups.list", {}, ["notifications"]);
  const [restore, setRestore] = useState<BackupFile | null>(null);
  const [deleteName, setDeleteName] = useState<string | null>(null);
  const list = b.data?.backups ?? [];
  const mb = (n: number) => `${(n / 1_048_576).toFixed(1)} MB`;
  return (
    <Card
      title="Backups"
      className="col-span-2"
      action={<Button size="sm" onClick={() => act(() => rpc("backups.create"), "Backup saved").then(() => b.reload())}>Back up now</Button>}
    >
      <p className="mb-3 text-xs text-muted">
        Copies of everything in Brimtail Studio (projects, memories, tasks, chats, settings), kept on this PC in <span className="font-mono text-fg">{b.data?.folder ?? "…"}</span>. One is made automatically each day when the app starts (the last 10 are kept). Project files themselves aren't included.
      </p>
      {b.data?.pending_restore && (
        <div className="mb-3 flex items-center gap-3 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-2.5 text-xs">
          <span className="flex-1"><b>Restore ready:</b> close and reopen Brimtail Studio to restore {b.data.pending_restore}.</span>
          <Button size="sm" variant="ghost" onClick={() => act(() => rpc("backups.cancel_restore"), "Restore cancelled").then(() => b.reload())}>Cancel restore</Button>
        </div>
      )}
      {list.length === 0 ? (
        <p className="text-xs text-muted">No backups yet. Press Back up now.</p>
      ) : (
        <div className="max-h-64 divide-y divide-line overflow-auto rounded-md border border-line">
          {list.map((x) => (
            <div key={x.name} className="flex items-center gap-2 px-3 py-1.5 text-xs">
              <span className="w-28 shrink-0 text-muted">{fmtTime(x.created_at)}</span>
              <Badge tone={x.kind === "manual" ? "blue" : x.kind === "auto" ? "gray" : "orange"}>{KIND[x.kind]}</Badge>
              <span className="flex-1 truncate font-mono text-[11px] text-muted">{x.name}</span>
              <span className="text-muted">{mb(x.size)}</span>
              <Button size="sm" variant="ghost" onClick={() => setRestore(x)}>Restore</Button>
              <Button size="sm" variant="ghost" className="text-red-400" onClick={() => setDeleteName(x.name)}>Delete</Button>
            </div>
          ))}
        </div>
      )}
      <Modal
        open={deleteName !== null}
        onClose={() => setDeleteName(null)}
        title="Delete this backup?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteName(null)}>Cancel</Button>
            <Button variant="danger" onClick={async () => {
              if (!deleteName) return;
              setDeleteName(null);
              await act(() => rpc("backups.delete", { name: deleteName }), "Backup deleted");
              b.reload();
            }}>Delete backup</Button>
          </>
        }
      >
        <p className="text-[13px]">Permanently delete <strong className="break-all font-mono">{deleteName}</strong>? This cannot be undone.</p>
      </Modal>
      <Modal
        open={!!restore}
        onClose={() => setRestore(null)}
        title="Restore this backup?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRestore(null)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                const name = restore!.name;
                setRestore(null);
                act(() => rpc("backups.restore", { name }), "Restore ready: close and reopen Brimtail Studio").then(() => b.reload());
              }}
            >
              Restore on next start
            </Button>
          </>
        }
      >
        <p className="text-[13px]">
          Brimtail Studio will go back to how it was at {restore ? fmtTime(restore.created_at) : ""}. Anything added since then (memories, tasks, messages) won't be in it. Your current data is backed up first, so you can switch back. The restore happens when you close and reopen the app.
        </p>
      </Modal>
    </Card>
  );
}
