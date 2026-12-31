// Agent Monitor: the one usage setting you choose (auto fresh starts), and each agent's rule strikes.
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Card, Toggle, agentTone } from "./ui";

interface Strikes { agent: string; count: number; needs_checkpoint: number; needs_rules: number; total: number; recent: { rule: string; detail: string; created_at: string }[] }

export default function UsageSaving() {
  const { project, settings, updateSettings } = useApp();
  const act = useAction();
  const strikes = useRpc<Strikes[]>(project ? "strikes.get" : null, { project_id: project?.id }, ["managed"]);
  const on = settings?.auto_fresh_starts ?? true;
  return (
    <Card title="Saving usage and following the rules">
      <div className="flex items-start gap-3">
        <Toggle checked={on} onChange={(v) => act(() => updateSettings({ auto_fresh_starts: v }), v ? "Auto fresh starts on" : "Auto fresh starts off")} />
        <div className="text-xs">
          <b>Auto fresh starts</b>
          <p className="mt-0.5 text-muted">
            When an agent finishes a task, or its conversation gets big, Brimtail saves its progress and starts it in a new conversation in its CLI. Long conversations get re-sent on every turn, so this saves a lot of usage.
            Nothing is lost: the new conversation gets a resume pack with its current task, its last checkpoint, the lessons for that kind of work, linked memories and recent decisions. Brimtail sets the limits.
          </p>
        </div>
      </div>
      <div className="mt-4 border-t border-line pt-3">
        <div className="mb-1 text-xs font-semibold">Rule strikes <span className="font-normal text-muted">(rules load once per conversation; Brimtail checks the ones it can see in each agent's actions, and again when each run ends)</span></div>
        <div className="grid grid-cols-2 gap-3">
          {(strikes.data ?? []).map((x) => (
            <div key={x.agent} className="rounded-md border border-line p-2 text-xs">
              <div className="flex items-center gap-2">
                <Badge tone={agentTone(x.agent)}>{label(x.agent)}</Badge>
                <span className={x.count >= 2 ? "text-orange-400" : ""}>{x.count}/3 strikes</span>
                {(x.needs_checkpoint || x.needs_rules) ? <Badge tone="orange">catching up: saving and re-reading the rules</Badge> : null}
                <span className="ml-auto text-muted">{x.total} in total</span>
              </div>
              {x.recent.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-[11px] text-muted">
                  {x.recent.slice(0, 3).map((r, i) => <li key={i}>{fmtTime(r.created_at)}: {r.detail}</li>)}
                </ul>
              )}
            </div>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-muted">Each miss gets a short reminder. At 3, the agent must save a checkpoint with a summary and re-read the rules before carrying on; then it starts again from 0.</p>
      </div>
    </Card>
  );
}
