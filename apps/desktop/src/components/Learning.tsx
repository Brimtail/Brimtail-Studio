// Team → Learning: what the skill journals hold, what each agent keeps getting wrong, and how the
// lessons handed over were rated. Every entry is a memory (group Skills/<skill>) and opens in the vault.
import { useState } from "react";
import { fmtTime, label, useApp, useRpc } from "../lib/hooks";
import { Badge, Card, Empty, Stat, agentTone } from "./ui";

interface Summary {
  skills: { skill: string; lessons: number; examples: number; repeats: number }[];
  served: { total: number; useful: number; not_useful: number };
  agents: Record<string, { skills: { skill: string; lessons: number; examples: number; top_mistakes: { title: string; repeats: number }[] }[]; repeat_findings: number }>;
  recent: { id: string; title: string; kind: string; skill: string; source: string; repeats: number; mistake?: boolean; updated_at: string }[];
}
/** Seen more than once: a mistake that came back (orange), or something that worked again (green). */
function Times({ n, mistake }: { n: number; mistake?: boolean }) {
  if (n <= 1) return null;
  return mistake ? <span className="text-orange-400" title="This went wrong more than once">×{n}</span> : <span className="text-emerald-400" title="This worked more than once">worked ×{n}</span>;
}
interface Entry { id: string; kind: string; title: string; text: string; repeats: number; mistake?: boolean; severity?: string; source?: string; verification: string }

const SOURCE: Record<string, string> = {
  review: "review finding",
  user_feedback: "your feedback",
  user_correction: "your correction in chat",
  help: "help request",
  completion: "what worked / didn't",
  agent_note: "agent's note",
  approved_work: "approved work",
  plan_feedback: "plan feedback",
};

export default function Learning() {
  const { project, go } = useApp();
  const sum = useRpc<Summary>(project ? "learning.summary" : null, { project_id: project?.id }, ["memories", "tasks"]);
  const [skill, setSkill] = useState<string | null>(null);
  const entries = useRpc<Entry[]>(project && skill ? "learning.journal" : null, { project_id: project?.id, skill }, ["memories"]);
  const d = sum.data;
  if (!d) return null;
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted">
        Every task has a skill. Lessons come in by themselves from review findings, your feedback and corrections, help requests and what worked / what didn't at the end of each task.
        They're handed to the agent when it claims a task in that skill. This makes their work better over time; it doesn't change the AI model itself.
      </p>
      <div className="grid grid-cols-4 gap-3">
        <Stat label="Skill journals" value={d.skills.length} />
        <Stat label="Lessons handed over" value={d.served.total} />
        <Stat label="Marked useful" value={d.served.useful} tone="text-green-400" />
        <Stat label="Marked not useful" value={d.served.not_useful} tone={d.served.not_useful ? "text-orange-400" : undefined} />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Card title="Skill journals">
          {d.skills.length === 0 ? (
            <Empty title="Nothing learned yet">The first review, correction or finished task starts a journal.</Empty>
          ) : (
            <div className="divide-y divide-line">
              {d.skills.map((s) => (
                <button key={s.skill} className={"flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-hover/50 " + (skill === s.skill ? "bg-hover/60" : "")} onClick={() => setSkill(skill === s.skill ? null : s.skill)}>
                  <span className="flex-1 font-medium">{label(s.skill)}</span>
                  <Badge>{s.lessons} lessons</Badge>
                  <Badge tone="yellow">{s.examples} examples</Badge>
                  {s.repeats > 0 && <Badge tone="orange">{s.repeats} repeated mistake{s.repeats === 1 ? "" : "s"}</Badge>}
                </button>
              ))}
            </div>
          )}
        </Card>
        <Card title="What went wrong, per agent">
          {Object.entries(d.agents).map(([a, x]) => (
            <div key={a} className="mb-3 last:mb-0">
              <div className="mb-1 flex items-center gap-2 text-xs">
                <Badge tone={agentTone(a)}>{label(a)}</Badge>
                <span className="text-muted">{x.repeat_findings} repeated mistake(s) flagged in reviews</span>
              </div>
              {x.skills.flatMap((s) => s.top_mistakes.map((m) => ({ ...m, skill: s.skill }))).length === 0 ? (
                <p className="text-[11px] text-muted">No mistakes noted about its work yet.</p>
              ) : (
                <ul className="space-y-0.5 text-[11px]">
                  {x.skills.flatMap((s) => s.top_mistakes.map((m) => ({ ...m, skill: s.skill }))).sort((p, q) => q.repeats - p.repeats).slice(0, 5).map((m, i) => (
                    <li key={i}>
                      <span className="text-muted">{label(m.skill)}:</span> {m.title} {m.repeats > 1 && <span className="text-orange-400">×{m.repeats}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </Card>
      </div>
      {skill && (
        <Card title={`${label(skill)} journal`}>
          {(entries.data ?? []).length === 0 ? (
            <p className="text-xs text-muted">Empty.</p>
          ) : (
            <div className="divide-y divide-line">
              {entries.data!.map((e) => (
                <button key={e.id} className="block w-full px-2 py-1.5 text-left text-xs hover:bg-hover/50" onClick={() => go("memory", e.id)} title="Open in the Memory Vault">
                  <div className="flex items-center gap-2">
                    <Badge tone={e.kind === "example" ? "yellow" : "green"}>{e.kind}</Badge>
                    <span className="flex-1 font-medium">{e.title}</span>
                    <Times n={e.repeats} mistake={e.mistake} />
                    <span className="text-muted">{SOURCE[e.source ?? ""] ?? e.source}</span>
                  </div>
                  <div className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-muted">{e.text}</div>
                </button>
              ))}
            </div>
          )}
        </Card>
      )}
      <Card title="Latest entries">
        {d.recent.length === 0 ? (
          <p className="text-xs text-muted">None yet.</p>
        ) : (
          <div className="divide-y divide-line">
            {d.recent.map((r) => (
              <button key={r.id} className="flex w-full items-center gap-2 px-2 py-1 text-left text-xs hover:bg-hover/50" onClick={() => go("memory", r.id)}>
                <Badge tone={r.kind === "example" ? "yellow" : "green"}>{r.kind}</Badge>
                <span className="text-muted">{label(r.skill ?? "general")}</span>
                <span className="flex-1 truncate">{r.title}</span>
                <Times n={r.repeats} mistake={r.mistake} />
                <span className="text-muted">{SOURCE[r.source] ?? r.source}</span>
                <span className="text-muted">{fmtTime(r.updated_at)}</span>
              </button>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
