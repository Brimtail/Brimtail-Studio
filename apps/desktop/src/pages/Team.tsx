import { useState } from "react";
import type { AbilityEvidence, AgentId, CapabilityCard, CollabSettings, Decision, Plan, Scorecard, Task, TrackRecord } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import Learning from "../components/Learning";
import { OpenWork } from "../components/OpenWork";
import { fmtTime, label, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Field, Input, NoProject, PageHeader, Select, Tabs, Textarea, Toggle, agentTone, cn, ask } from "../components/ui";

const NAME: Record<string, string> = { claude: "Claude", codex: "Codex", user: "You", system: "Brimtail" };
const PLAN_TONE: Record<string, string> = { proposed: "yellow", changes_requested: "orange", agreed: "green", rejected: "red", superseded: "gray", needs_user: "purple" };
const KIND_LABEL: Record<string, string> = {
  disagreement: "Disagreement",
  missing_requirement: "Missing requirement",
  risky_action: "Risky action",
  plan_approval: "Plan approval",
  review_deadlock: "Review stuck",
  needs_input: "Needs your input",
  concept_approval: "Approve the look",
  other: "Question",
};

const kindLabel = (d: Decision) => (d.ref_type === "task_review" ? "Review" : d.ref_type === "task_undo" ? "Keep or undo" : d.ref_type === "skill" ? "Skill" : KIND_LABEL[d.kind]);

/** An image (or file) attached to a decision, e.g. concept art to approve. */
function DecisionImage({ id }: { id: string }) {
  const { project, go } = useApp();
  const a = useRpc<{ title: string; versions?: { mime: string }[] }>("artifacts.get", { project_id: project!.id, id });
  const mime = a.data?.versions?.[0]?.mime ?? "";
  const isImg = mime.startsWith("image/") && mime !== "image/svg+xml";
  const c = useRpc<{ data_url: string | null }>(isImg ? "artifacts.content" : null, { project_id: project!.id, id });
  if (!a.data) return null;
  return (
    <button onClick={() => go("artifacts", id)} title={`${a.data.title}: open in Artifacts`} className="text-left">
      {isImg && c.data?.data_url ? (
        <img src={c.data.data_url} alt={a.data.title} className="max-h-64 max-w-96 rounded-md border border-line object-contain" />
      ) : (
        <span className="rounded border border-line px-2 py-1 text-[11px]">{a.data.title}</span>
      )}
    </button>
  );
}

type Tab = "decisions" | "plans" | "skills" | "learning" | "settings";

/** How Claude and Codex work together in this project: your decisions, their plans, their skills and results, and the rules. */
export default function TeamPage() {
  const { project } = useApp();
  const [tab, setTab] = useState<Tab>("decisions");
  const decisions = useRpc<Decision[]>(project ? "team.decisions" : null, { project_id: project?.id }, ["team", "messages"]);
  const plans = useRpc<Plan[]>(project ? "team.plans" : null, { project_id: project?.id }, ["team"]);
  if (!project) return <NoProject />;
  const waiting = (plans.data ?? []).filter((p) => p.status === "needs_user").length;
  const open = (decisions.data ?? []).filter((d) => d.status === "open").length;
  return (
    <div>
      <PageHeader
        title="Team"
        subtitle="Claude and Codex organize the work themselves: they share what they can do, agree a plan, review each other, and ask you when they can't settle something. Brimtail enforces the rules."
      />
      <div className="space-y-4 p-6">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: "decisions", label: <span className="flex items-center gap-1.5">Your decisions {open > 0 && <Badge tone="purple">{open}</Badge>}</span> },
            { value: "plans", label: <span className="flex items-center gap-1.5">Plans {waiting > 0 && <Badge tone="purple">{waiting}</Badge>}</span> },
            { value: "skills", label: "Skills and track record" },
            { value: "learning", label: "Learning" },
            { value: "settings", label: "Rules and settings" },
          ]}
        />
        {tab === "decisions" && <Decisions items={decisions.data ?? []} reload={decisions.reload} />}
        {tab === "plans" && <Plans />}
        {tab === "skills" && <Skills />}
        {tab === "learning" && <Learning />}
        {tab === "settings" && <TeamSettings />}
      </div>
    </div>
  );
}

// ---------------- decisions ----------------

function Decisions({ items, reload }: { items: Decision[]; reload: () => void }) {
  const open = items.filter((d) => d.status === "open");
  const done = items.filter((d) => d.status !== "open");
  const [showDone, setShowDone] = useState(false);
  return (
    <div className="space-y-3">
      {open.length === 0 ? (
        <Card>
          <Empty title="Nothing waiting for you">When the agents disagree, find a requirement missing, want to do something risky, or need a plan approved, the question shows up here.</Empty>
        </Card>
      ) : (
        open.map((d) => <DecisionCard key={d.id} d={d} onDone={reload} />)
      )}
      {done.length > 0 && (
        <button className="text-xs text-muted hover:text-fg" onClick={() => setShowDone(!showDone)}>
          {showDone ? "Hide answered" : `Answered (${done.length})`}
        </button>
      )}
      {showDone &&
        done.map((d) => (
          <div key={d.id} className="rounded-md border border-line px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Badge>{kindLabel(d)}</Badge>
              <span className="font-medium">{d.title}</span>
              <span className="flex-1" />
              <span className="text-muted">{fmtTime(d.answered_at)}</span>
            </div>
            <div className="mt-1 text-muted">
              {d.status === "cancelled" ? (d.ref_type === "plan" ? "Plan cancelled" : "Closed without an answer") : <>You chose <b className="text-fg">{d.answer}</b>{d.answer_notes ? ` · ${d.answer_notes}` : ""}</>}
            </div>
          </div>
        ))}
    </div>
  );
}

function DecisionCard({ d, onDone }: { d: Decision; onDone: () => void }) {
  const { project } = useApp();
  const act = useAction();
  const [choice, setChoice] = useState<string>("");
  const [custom, setCustom] = useState("");
  const [notes, setNotes] = useState("");
  const answer = choice === "__custom" ? custom : choice;
  const send = () => act(() => rpc("team.answer_decision", { project_id: project!.id, id: d.id, answer, notes: notes || undefined }), d.ref_type === "plan" && /^deny/i.test(answer) ? "Plan cancelled" : d.ref_type === "task_undo" && /^undo/i.test(answer) ? "Undone" : d.ref_type === "task_undo" && /^keep/i.test(answer) ? "Kept" : "Sent").then(onDone);
  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          <Badge tone="purple">{kindLabel(d)}</Badge>
          {d.title}
        </span>
      }
      action={<span className="text-[11px] text-muted">from {NAME[d.raised_by] ?? d.raised_by} · {fmtTime(d.created_at)}</span>}
    >
      <p className="text-[13px]">{d.question}</p>
      {d.ref_type === "task_review" && d.ref_id && <div className="mt-2"><OpenWork taskId={d.ref_id} /></div>}
      {d.context && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-panel-2 p-2.5 text-[12px] text-muted">{d.context}</pre>}
      {(d.attachments ?? []).length > 0 && <div className="mt-2 flex flex-wrap gap-2">{d.attachments!.map((id) => <DecisionImage key={id} id={id} />)}</div>}
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {d.options.map((o) => (
          <button
            key={o.label}
            onClick={() => setChoice(o.label)}
            className={cn("rounded-md border p-2.5 text-left text-xs transition-colors", choice === o.label ? "border-accent bg-accent/10" : "border-line hover:bg-hover/50")}
          >
            <div className="flex items-center gap-2 font-medium">
              {o.label}
              {o.by && <Badge tone={agentTone(o.by)}>{NAME[o.by] ?? o.by}'s view</Badge>}
            </div>
            {o.description && <div className="mt-1 text-muted">{o.description}</div>}
          </button>
        ))}
        <button
          onClick={() => setChoice("__custom")}
          className={cn("rounded-md border p-2.5 text-left text-xs", choice === "__custom" ? "border-accent bg-accent/10" : "border-line hover:bg-hover/50")}
        >
          <div className="font-medium">Something else</div>
          <div className="mt-1 text-muted">Write your own answer.</div>
        </button>
      </div>
      {choice === "__custom" && <Input className="mt-2" placeholder="Your answer" value={custom} onChange={(e) => setCustom(e.target.value)} />}
      <Textarea className="mt-2 min-h-14" placeholder="Notes for the agents (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} />
      <div className="mt-2 flex gap-2">
        <Button onClick={send} disabled={!answer.trim()}>Send decision</Button>
        {d.ref_type !== "plan" && <Button variant="ghost" title="Closes this question without an answer. Nothing else changes." onClick={() => act(() => rpc("team.cancel_decision", { project_id: project!.id, id: d.id }), "Question closed").then(onDone)}>Dismiss</Button>}
        <span className="self-center text-[11px] text-muted">
          {d.ref_type === "task_undo" ? "Brimtail does this itself; no agent has to run." : d.ref_type === "plan" ? "The Plans tab is updated too." : "The agents are told your answer (this wakes them in managed mode)."}
        </span>
      </div>
    </Card>
  );
}

// ---------------- plans ----------------

function Plans() {
  const { project } = useApp();
  const act = useAction();
  const plans = useRpc<Plan[]>("team.plans", { project_id: project!.id }, ["team", "tasks"]);
  const list = plans.data ?? [];
  const [showOld, setShowOld] = useState(false);
  const tasks = useRpc<Task[]>("tasks.list", { project_id: project!.id }, ["tasks"]);
  const unfinished = (p: Plan) => (tasks.data ?? []).filter((t) => p.created_task_ids.includes(t.id) && !["completed", "cancelled", "failed"].includes(t.status));
  const visible = showOld ? list : list.filter((p) => p.status !== "superseded");
  if (!list.length)
    return (
      <Card>
        <Empty title="No plans yet">Give both agents an objective in Agent Chat (To: everyone). One proposes a plan with roles and tasks; the other agrees or asks for changes. Tasks are created once they agree.</Empty>
      </Card>
    );
  return (
    <div className="space-y-3">
      {visible.map((p) => (
        <Card
          key={p.id}
          title={
            <span className="flex items-center gap-2">
              {p.title}
              <Badge tone={p.finished ? "blue" : PLAN_TONE[p.status]}>{p.finished ? "Finished" : p.status === "needs_user" ? "Waiting for you" : p.status === "rejected" && p.responses.some((r: any) => r.agent === "user") ? "Cancelled by you" : label(p.status)}</Badge>
              <span className="text-[11px] font-normal text-muted">round {p.round} · proposed by {NAME[p.proposed_by] ?? p.proposed_by}</span>
            </span>
          }
          action={
            <span className="flex items-center gap-2 text-[11px] text-muted">
              {(["proposed", "changes_requested", "needs_user"].includes(p.status) || (p.status === "agreed" && unfinished(p).length > 0)) && p.status !== "needs_user" && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-red-400"
                  title="Cancel this plan: it stops counting as the open plan, so the agents can propose a new one"
                  onClick={async () => (await ask(p.status === "agreed" ? `Cancel the plan "${p.title}" and its ${unfinished(p).length} unfinished task(s)? Finished tasks and files stay.` : `Cancel the plan "${p.title}"? No tasks were made from it yet.`)) && act(() => rpc("team.cancel_plan", { project_id: project!.id, id: p.id }), "Plan cancelled").then(() => (plans.reload(), tasks.reload()))}
                >
                  Cancel plan
                </Button>
              )}
              {fmtTime(p.created_at)}
            </span>
          }
        >
          {p.objective && <p className="text-xs"><b>Objective:</b> {p.objective}</p>}
          {p.approach && <p className="mt-1 whitespace-pre-wrap text-xs text-muted">{p.approach}</p>}
          {Object.keys(p.roles).length > 0 && (
            <div className="mt-2 flex flex-wrap gap-3 text-xs">
              {(Object.entries(p.roles) as [AgentId, string][]).map(([a, r]) => (
                <span key={a}><Badge tone={agentTone(a)}>{NAME[a]}</Badge> {r}</span>
              ))}
            </div>
          )}
          {(p.milestones ?? []).length > 0 && (
            <div className="mt-2 space-y-0.5 text-xs">
              {p.milestones!.map((m) => (
                <div key={m.name}><b>{m.name}</b> <span className="text-muted">· done when: {m.done_when || "—"}</span></div>
              ))}
            </div>
          )}
          {(p.checks ?? []).length > 0 && (
            <div className="mt-2 space-y-1 rounded-md border border-line p-2 text-xs">
              <div className="font-semibold">Brimtail's check</div>
              {p.checks!.map((c, i) => (
                <div key={i} className={c.level === "blocking" ? "text-red-400" : "text-yellow-400/90"}>
                  {c.level === "blocking" ? "Must fix: " : "Gap: "}
                  <span className="text-fg/90">{c.text}</span>
                </div>
              ))}
            </div>
          )}
          <table className="mt-3 w-full text-xs">
            <thead className="text-left text-muted">
              <tr><th className="py-1 font-normal">#</th><th className="font-normal">Task</th><th className="font-normal">Who</th><th className="font-normal">Needs</th><th className="font-normal">Size</th><th className="font-normal">Skill</th><th className="font-normal">Criteria</th><th className="font-normal">After</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {p.tasks.map((t, i) => (
                <tr key={i}>
                  <td className="py-1.5 text-muted">{i}</td>
                  <td title={[t.deliverable && `Deliverable: ${t.deliverable}`, t.milestone && `Milestone: ${t.milestone}`, t.installs?.length && `Installs: ${t.installs.join(", ")}`].filter(Boolean).join("\n")}>{t.title}</td>
                  <td title={t.why ? `Why: ${t.why}` : undefined}><Badge tone={agentTone(t.assigned_agent)}>{NAME[t.assigned_agent]}</Badge></td>
                  <td className="text-muted">{t.needs?.length ? t.needs.map((n) => label(n)).join(", ") : "—"}</td>
                  <td className="text-muted">{t.size ?? "—"}</td>
                  <td className="text-muted">{t.skill_area ?? "—"}</td>
                  <td className="text-muted">{t.acceptance_criteria.length}</td>
                  <td className="text-muted">{t.depends_on?.length ? t.depends_on.join(", ") : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {p.responses.length > 0 && (
            <div className="mt-3 space-y-1 border-t border-line pt-2 text-xs">
              {p.responses.map((r, i) => (
                <div key={i}>
                  <Badge tone={agentTone(r.agent)}>{NAME[r.agent] ?? r.agent}</Badge> <b>{label(r.verdict)}</b>
                  {r.notes ? <span className="text-muted"> · {r.notes}</span> : null}
                </div>
              ))}
            </div>
          )}
          {p.status === "agreed" && <p className="mt-2 text-[11px] text-muted">{p.created_task_ids.length} task(s) created in Task Manager.</p>}
          {p.status === "needs_user" && <AnswerPlan id={p.id} onDone={plans.reload} />}
        </Card>
      ))}
      {list.some((p) => p.status === "superseded") && (
        <button className="text-xs text-muted hover:text-fg" onClick={() => setShowOld(!showOld)}>
          {showOld ? "Hide earlier versions" : "Show earlier versions"}
        </button>
      )}
    </div>
  );
}

/** Approve, change or deny a plan right where you read it (the same question as in Your decisions). */
function AnswerPlan({ id, onDone }: { id: string; onDone: () => void }) {
  const { project } = useApp();
  const act = useAction();
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async (answer: string, done: string) => {
    setBusy(true);
    await act(() => rpc("team.answer_plan", { project_id: project!.id, id, answer, notes: notes.trim() || undefined }), done);
    setBusy(false);
    onDone();
  };
  return (
    <div className="mt-3 space-y-2 rounded-md border border-accent/40 bg-accent/5 p-3">
      <div className="text-xs font-semibold">Your answer</div>
      <Textarea className="min-h-12" placeholder="Notes for the agents (needed for Request changes)" value={notes} onChange={(e) => setNotes(e.target.value)} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => send("Approve this plan", "Plan approved")}>Approve plan</Button>
        <Button size="sm" disabled={busy || !notes.trim()} onClick={() => send("Request changes", "Changes requested")}>Request changes</Button>
        <Button size="sm" variant="ghost" className="text-red-400" disabled={busy} onClick={() => send("Deny plan", "Plan cancelled")}>Deny plan</Button>
      </div>
    </div>
  );
}

// ---------------- skills and track record ----------------

function Skills() {
  const { project } = useApp();
  const caps = useRpc<Partial<Record<AgentId, CapabilityCard>>>("team.capabilities", { project_id: project!.id }, ["team"]);
  const tr = useRpc<{ records: TrackRecord[]; rules: string }>("team.track_records", {}, ["tasks", "team"]);
  const cards = useRpc<Scorecard[]>("team.scorecards", { project_id: project!.id }, ["tasks", "team"]);
  const detected = useRpc<Partial<Record<AgentId, { tools: string[]; plugins: string[]; skills: string[]; mcp_servers: string[]; source: string; detected_at: string }>>>("team.detected", {}, ["managed"]);
  const abilities = useRpc<Record<AgentId, AbilityEvidence[]>>("team.abilities", { project_id: project!.id }, ["managed", "integrations"]);
  const [openCard, setOpenCard] = useState<string | null>(null);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4">
        {(["claude", "codex"] as AgentId[]).map((a) => {
          const c = caps.data?.[a];
          const all = (tr.data?.records ?? []).filter((r) => r.agent_id === a);
          // A skill row identical to "All work" (every task in one area) adds nothing.
          const rows = all.filter((r) => r.skill_area === "all" || r.tasks !== all[0]?.tasks);
          return (
            <Card
              key={a}
              title={<span className="flex items-center gap-2"><Badge tone={agentTone(a)}>{NAME[a]}</Badge> what it says it can do</span>}
              action={<span className="text-[11px] text-muted">{c ? `shared ${fmtTime(c.updated_at)}` : "not shared yet"}</span>}
            >
              {!c ? (
                <p className="text-xs text-muted">{NAME[a]} shares this at the start of new work (agent_share_capabilities).</p>
              ) : (
                <div className="space-y-2 text-xs">
                  <div className="text-[11px] text-muted">Self-reported by {NAME[a]}: Brimtail can't see inside the agent to confirm it.</div>
                  {c.strengths.length > 0 && <div><b>Strengths:</b> {c.strengths.join(", ")}</div>}
                  {c.limitations.length > 0 && <div><b>Limits:</b> {c.limitations.join(", ")}</div>}
                  {c.tools.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {c.tools.map((t) => (
                        <span key={t.name} title={t.description} className="rounded border border-line px-1.5 py-0.5 text-[11px]">
                          {t.name} <span className="text-muted">· {t.kind.replace("_", " ")}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  {c.notes && <div className="text-muted">{c.notes}</div>}
                </div>
              )}
              <div className="mt-3 border-t border-line pt-2 text-xs">
                <div className="mb-1 font-semibold">Abilities <span className="font-normal text-muted">(found by Brimtail from what's installed; plans are checked against these)</span></div>
                {(abilities.data?.[a] ?? []).length === 0 ? (
                  <span className="text-muted">None found yet.</span>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {abilities.data![a].map((x) => (
                      <span
                        key={x.ability}
                        className="rounded border border-line px-1.5 py-0.5 text-[11px]"
                        title={x.from.map((f) => `${f.kind.replace("_", " ")} ${f.name}${f.says ? `: ${f.says}` : ""}`).join("\n")}
                      >
                        {label(x.ability)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <Installed d={detected.data?.[a]} onRefresh={() => rpc("team.refresh_detected").then(() => { detected.reload(); abilities.reload(); })} />
              <div className="mt-3 border-t border-line pt-2">
                <div className="mb-1 text-xs font-semibold">Track record <span className="font-normal text-muted">(all projects, from real results)</span></div>
                {rows.length === 0 || rows[0].tasks === 0 ? (
                  <p className="text-xs text-muted">No completed tasks yet.</p>
                ) : (
                  <table className="w-full text-xs">
                    <thead className="text-left text-muted">
                      <tr><th className="py-0.5 font-normal">Skill</th><th className="font-normal">Tasks</th><th className="font-normal">Avg score</th><th className="font-normal">Review rounds</th><th className="font-normal">Self-rating vs result</th><th className="font-normal" title="Latest 3 scores minus the first 3 (needs 4+ tasks)">Trend</th><th className="font-normal" title="Review findings that repeated a mistake already in the skill journal">Repeats</th></tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.skill_area} className={r.skill_area === "all" ? "font-medium" : ""}>
                          <td className="py-0.5">{r.skill_area === "all" ? "All work" : r.skill_area}</td>
                          <td>{r.tasks}</td>
                          <td>{r.enough_data ? r.avg_score : <span className="text-muted">not enough data</span>}</td>
                          <td>{r.enough_data ? r.avg_review_rounds : "—"}</td>
                          <td>{r.avg_calibration === null ? "—" : r.avg_calibration > 5 ? <span className="text-orange-400">rates itself {r.avg_calibration} higher</span> : r.avg_calibration < -5 ? <span className="text-accent">rates itself {-r.avg_calibration} lower</span> : "about right"}</td>
                          <td>{r.trend == null ? "—" : r.trend > 0 ? <span className="text-green-400">+{r.trend} better</span> : r.trend < 0 ? <span className="text-orange-400">{r.trend} worse</span> : "steady"}</td>
                          <td>{r.repeat_mistakes ? <span className="text-orange-400">{r.repeat_mistakes}</span> : 0}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </Card>
          );
        })}
      </div>
      <Card title="Task scores in this project">
        <p className="mb-2 text-[11px] text-muted">{tr.data?.rules}</p>
        {(cards.data ?? []).length === 0 ? (
          <p className="text-xs text-muted">Scores appear as tasks are completed.</p>
        ) : (
          <div className="divide-y divide-line rounded-md border border-line">
            {cards.data!.map((c) => (
              <div key={c.task_id}>
                <button className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-hover/50" onClick={() => setOpenCard(openCard === c.task_id ? null : c.task_id)}>
                  <span className={cn("w-9 font-semibold tabular-nums", c.score >= 85 ? "text-emerald-400" : c.score >= 60 ? "text-yellow-400" : "text-red-400")}>{c.score}</span>
                  <Badge tone={agentTone(c.agent_id)}>{NAME[c.agent_id]}</Badge>
                  <span className="flex-1 truncate">{c.title}</span>
                  <span className="text-muted">{c.skill_area}</span>
                  {c.self_rating !== null && <span className="text-muted">self {c.self_rating}/10</span>}
                  <span className="w-20 text-right text-muted">{fmtTime(c.completed_at)}</span>
                </button>
                {openCard === c.task_id && (
                  <div className="space-y-0.5 bg-panel-2 px-12 py-2 text-[11px]">
                    <div>Starts at 100</div>
                    {c.breakdown.length === 0 && <div className="text-muted">No deductions: approved first time, no findings, never reopened.</div>}
                    {c.breakdown.map((b, i) => (
                      <div key={i}>{b.points} · {b.reason}</div>
                    ))}
                    <div className="text-muted">
                      Criteria {c.criteria.met}/{c.criteria.total}
                      {c.minutes !== null ? ` · took ${c.minutes} min` : ""}
                      {c.handed_off_from ? ` · started by ${NAME[c.handed_off_from]}` : ""}
                      {c.calibration !== null ? ` · self-rating ${c.self_rating}/10 vs result ${c.score}` : ""}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

// ---------------- rules and settings ----------------

function TeamSettings() {
  const { project } = useApp();
  const act = useAction();
  const st = useRpc<CollabSettings>("team.settings", { project_id: project!.id }, ["team", "projects"]);
  const rules = useRpc<{ files: { name: string; has_block: boolean }[] }>(project!.root_path ? "rules.status" : null, { project_id: project!.id }, ["projects"]);
  if (!st.data) return null;
  const c = st.data;
  const save = (patch: Partial<CollabSettings>) => act(() => rpc("team.update_settings", { project_id: project!.id, patch })).then(() => st.reload());
  const hasRules = rules.data?.files.some((f) => f.has_block);
  return (
    <div className="grid grid-cols-2 gap-4">
      <Card title="How much the agents decide on their own">
        <div className="space-y-3 text-xs">
          <Field label="Your approval">
            <Select value={c.approval_policy} onChange={(e) => save({ approval_policy: e.target.value as CollabSettings["approval_policy"] })}>
              <option value="approve_plans">Approve every plan before work starts</option>
              <option value="risky_only">Only ask me about risky actions (recommended)</option>
              <option value="autonomous">Autonomous within their permissions</option>
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Plan rounds before you're asked">
              <Input type="number" min={1} max={20} defaultValue={c.max_planning_rounds} key={`p${c.max_planning_rounds}`} onBlur={(e) => Number(e.target.value) !== c.max_planning_rounds && save({ max_planning_rounds: Number(e.target.value) })} />
            </Field>
            <Field label="Review rounds before you're asked">
              <Input type="number" min={1} max={20} defaultValue={c.max_review_rounds} key={`r${c.max_review_rounds}`} onBlur={(e) => Number(e.target.value) !== c.max_review_rounds && save({ max_review_rounds: Number(e.target.value) })} />
            </Field>
          </div>
          <Toggle checked={c.capability_checkin} onChange={(v) => save({ capability_checkin: v })} label="Agents confirm they're connected and share their skills at the start of new work" />
          <Field label="Show what the agents do in chat">
            <Select value={c.chat_activity ?? "all"} onChange={(e) => save({ chat_activity: e.target.value as CollabSettings["chat_activity"] })}>
              <option value="all">Everything (skills shared, tasks started and finished, memories, locks, checkpoints)</option>
              <option value="key">Key events only (skills, tasks, findings answered, blockers)</option>
              <option value="off">Off</option>
            </Select>
          </Field>
          <p className="text-[11px] text-muted">Always enforced, whatever you pick: nobody approves their own work, blocking review findings must be dealt with, an approval goes stale if the files change, and paid services are never added.</p>
        </div>
      </Card>
      <Card title="Rules file in the project folder">
        <p className="text-xs text-muted">
          Adds a Brimtail Studio section to <span className="font-mono">CLAUDE.md</span> (read by Claude Code) and <span className="font-mono">AGENTS.md</span> (read by Codex) in{" "}
          <span className="font-mono text-fg">{project!.root_path ?? "(no folder linked)"}</span>, so any chat you open there follows the check-in and teamwork rules from its first message. Only that marked section is ever changed; anything else in those files stays yours. It's added automatically when you use "Connect automatically".
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          {rules.data?.files.map((f) => (
            <Badge key={f.name} tone={f.has_block ? "green" : "gray"}>{f.name}: {f.has_block ? "has rules" : "no rules"}</Badge>
          ))}
        </div>
        <div className="mt-3 flex gap-2">
          <Button size="sm" disabled={!project!.root_path} onClick={() => act(() => rpc("rules.write", { project_id: project!.id }), "Rules written").then(() => rules.reload())}>
            {hasRules ? "Update rules" : "Add rules"}
          </Button>
          {hasRules && (
            <Button size="sm" variant="ghost" className="text-red-400" onClick={() => act(() => rpc("rules.remove", { project_id: project!.id }), "Rules removed").then(() => rules.reload())}>
              Remove rules
            </Button>
          )}
        </div>
        <p className="mt-2 text-[11px] text-muted">Changed a setting on the left? Press Update rules so the file matches.</p>
      </Card>
    </div>
  );
}

/** What Brimtail found installed for an agent (verified, names only). */
function Installed({ d, onRefresh }: { d?: { tools: string[]; plugins: string[]; skills: string[]; mcp_servers: string[]; source: string; detected_at: string }; onRefresh: () => void }) {
  const [all, setAll] = useState(false);
  const groups: [string, string[]][] = d ? [["Plugins", d.plugins], ["Skills", d.skills], ["MCP servers", d.mcp_servers], ["Built-in tools", d.tools]] : [];
  return (
    <div className="mt-3 border-t border-line pt-2 text-xs">
      <div className="mb-1 flex items-center gap-2">
        <span className="font-semibold">Installed</span>
        <span className="text-muted">
          {d ? `found by Brimtail from ${d.source === "run" ? "its last automatic run" : "its config folder"} · ${fmtTime(d.detected_at)}` : "not checked yet"}
        </span>
        <div className="flex-1" />
        <button className="text-accent hover:underline" onClick={onRefresh}>Check again</button>
      </div>
      {d &&
        groups.map(([label, xs]) =>
          xs.length ? (
            <div key={label} className="mb-1">
              <span className="text-muted">{label} ({xs.length}): </span>
              {(all ? xs : xs.slice(0, 12)).join(", ")}
              {!all && xs.length > 12 && <button className="ml-1 text-accent" onClick={() => setAll(true)}>+{xs.length - 12} more</button>}
            </div>
          ) : null,
        )}
      {d && groups.every(([, xs]) => !xs.length) && <p className="text-muted">Nothing found yet. A full list appears after the agent's next automatic run.</p>}
    </div>
  );
}
