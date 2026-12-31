// Skills: Brimtail's skill library. Add every skill you've downloaded at once; Brimtail checks each one
// and the agents turn on what fits each task themselves, so they don't pay for all of them every session.
import { useState } from "react";
import { FolderInput, Search, ShieldAlert, Trash2 } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Empty, Input, PageHeader, Select, Textarea, Toggle, cn, ask, note } from "../components/ui";

interface Skill {
  id: string; name: string; description: string; agents: "claude" | "codex" | "both"; source: string; files: number; size: number;
  risks: { file: string; what: string; danger?: boolean }[]; on: boolean;
  sites: string[]; reviewed_at: string | null; locked: boolean; report?: string | null; on_by: string | null; on_why: string; wanted_by: string | null; wanted_why: string; helped: number; not_helped: number;
}

const WHO: Record<string, string> = { user: "you", claude: "Claude", codex: "Codex" };

/** The websites agents' commands may reach. */
function Sites() {
  const act = useAction();
  const d = useRpc<{ builtin: string[]; yours: string[]; codex_network: boolean }>("sites.get", {}, ["settings"]);
  const [text, setText] = useState<string | null>(null);
  const val = text ?? (d.data?.yours ?? []).join("\n");
  return (
    <Card title="Allowed websites">
      <p className="mb-2 text-xs text-muted">
        Claude's commands (downloads, scripts) may only contact these sites, and can't print your environment variables. This catches ordinary leaks and careless skills; it isn't a guarantee against a program built to hide.
      </p>
      <p className="mb-2 text-[11px] text-muted"><b>Always allowed:</b> {(d.data?.builtin ?? []).join(", ")}</p>
      <Textarea className="min-h-16 font-mono text-xs" placeholder={"Your own, one per line, e.g.\nexample.com"} value={val} onChange={(e) => setText(e.target.value)} />
      <div className="mt-2 flex items-center gap-3">
        <Button size="sm" disabled={text === null} onClick={() => act(() => rpc("sites.set", { sites: val.split(/[\s,]+/).filter(Boolean) }), "Websites saved").then(() => (setText(null), d.reload()))}>Save</Button>
        <span className="flex-1" />
        <span className="text-xs">Internet for Codex's commands</span>
        <Toggle
          checked={!!d.data?.codex_network}
          onChange={async (v) => (!v || (await ask("Codex's commands can't be limited to a list of websites: on means every website. Turn it on?"))) && act(() => rpc("settings.update", { patch: { codex_network: v } }), v ? "On from Codex's next run (Full permission only)" : "Codex's commands are offline").then(() => d.reload())}
        />
      </div>
    </Card>
  );
}

export default function SkillsPage() {
  const { project } = useApp();
  const act = useAction();
  const [q, setQ] = useState("");
  const [show, setShow] = useState<"all" | "on" | "suggested" | "wanted" | "locked" | "risky">("all");
  const [adding, setAdding] = useState(false);
  const [reporting, setReporting] = useState<string | null>(null);
  const [folder, setFolder] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const list = useRpc<Skill[]>("skills.list", { query: q || undefined, project_id: project?.id }, ["integrations"]);
  const suggested = useRpc<string[]>(project ? "skills.suggest" : null, { project_id: project?.id }, ["integrations", "team"]);
  const sug = new Set(suggested.data ?? []);
  const all = list.data ?? [];
  const items = all.filter((k) => (show === "on" ? k.on : show === "suggested" ? sug.has(k.id) : show === "wanted" ? !!k.wanted_by : show === "locked" ? k.locked : show === "risky" ? k.risks.length > 0 : true));
  const setOn = (ids: string[], on: boolean, msg: string) => act(() => rpc("skills.set_project", { project_id: project!.id, ids, on }), msg).then(() => list.reload());

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Skills"
        subtitle="Add every skill at once: they're kept here, not installed into Claude or Codex (which would load all of them into every session). The agents search it and turn on what fits each task by themselves. Skills with safety warnings stay locked until you allow them."
      />
      <div className="space-y-4 overflow-auto p-6">
        <Card title="Add skills">
          <p className="mb-2 text-xs text-muted">
            Point Brimtail at the folder where you downloaded skill repos. It finds every skill (any folder with a SKILL.md), copies it into its library and checks every script inside.
            Adding the same folder again updates them. Plugins with hooks or MCP servers aren't added: those run code on their own, so install them by hand after checking.
          </p>
          <div className="flex gap-2">
            <Input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="C:\Users\you\Desktop\Skills\library" />
            <Button
              variant="primary"
              disabled={adding}
              onClick={() => {
                setAdding(true);
                act(async () => {
                  const r = await rpc<{ found: number; added: number; updated: number; removed: number; skipped: unknown[]; total: number }>("skills.import", { folder });
                  list.reload();
                  return r;
                }, "Skills added").then((r: any) => r && note(`Found ${r.found} skills: ${r.added} new, ${r.updated} updated, ${r.skipped.length} skipped${r.removed ? `, ${r.removed} test examples removed` : ""}. ${r.total} in the library.`)).finally(() => setAdding(false));
              }}
            >
              <FolderInput size={13} /> {adding ? "Adding…" : "Add from folder"}
            </Button>
          </div>
        </Card>

        <Sites />

        <Card title={`Library (${all.length})`}>
          <div className="mb-3 flex gap-2">
            <div className="relative flex-1">
              <Search size={14} className="absolute left-2.5 top-2 text-muted" />
              <Input className="pl-8" placeholder="Search skills" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Select className="w-56" value={show} onChange={(e) => setShow(e.target.value as any)}>
              <option value="all">All skills</option>
              <option value="on">On for {project?.name ?? "this project"}</option>
              <option value="suggested">Suggested for {project?.name ?? "this project"}</option>
              <option value="wanted">Wanted by the agents ({all.filter((k) => k.wanted_by).length})</option>
              <option value="locked">Locked (needs your OK)</option>
              <option value="risky">With risk notes</option>
            </Select>
          </div>
          {items.length === 0 ? (
            <Empty title={all.length ? "Nothing here" : "No skills yet"}>{all.length ? "Try another search or filter." : "Add the folder with your downloaded skill repos above."}</Empty>
          ) : (
            <div className="divide-y divide-line rounded-md border border-line">
              {items.map((k) => (
                <div key={k.id} className="px-3 py-2">
                  <div className="flex items-center gap-2 text-xs">
                    {project && <Toggle checked={k.on && !k.locked} onChange={(v) => k.locked && v ? setOpen(k.id) : setOn([k.id], v, v ? `${k.name} on for ${project.name}` : `${k.name} off`)} />}
                    <button className="flex-1 truncate text-left font-medium" onClick={() => setOpen(open === k.id ? null : k.id)}>{k.name}</button>
                    {k.on && k.on_by && <span className="text-[11px] text-muted" title={k.on_why || undefined}>on by {WHO[k.on_by] ?? k.on_by}</span>}
                    {k.helped + k.not_helped > 0 && <span className="text-[11px] text-muted">helped {k.helped} of {k.helped + k.not_helped}</span>}
                    {k.wanted_by && <Badge tone="yellow">{WHO[k.wanted_by] ?? k.wanted_by} wanted this</Badge>}
                    {k.locked && <Badge tone="red">locked</Badge>}
                    {sug.has(k.id) && !k.on && <Badge tone="purple">suggested</Badge>}
                    <Badge tone={k.agents === "both" ? "gray" : k.agents === "claude" ? "claude" : "codex"}>{k.agents === "both" ? "Claude + Codex" : k.agents}</Badge>
                    {k.risks.length > 0 && <span title="Has things worth checking (scripts that download, install, make network calls...)"><Badge tone="orange"><ShieldAlert size={11} /> {k.risks.length}</Badge></span>}
                    <span className="w-40 truncate text-right text-muted">{k.source}</span>
                    <Button size="icon" variant="ghost" title="Remove from the library" onClick={async () => (await ask(`Remove "${k.name}" from the library? It's also taken out of any project it's on.`)) && act(() => rpc("skills.delete", { id: k.id }), "Removed").then(() => list.reload())}><Trash2 size={12} /></Button>
                  </div>
                  <p className={cn("mt-0.5 text-[11px] text-muted", open !== k.id && "line-clamp-1")}>{k.description || "No description."}</p>
                  {k.on && k.on_why && <p className="text-[11px] text-muted">Why it's on: {k.on_why}</p>}
                  {k.wanted_by && k.wanted_why && <p className="text-[11px] text-muted">Why {WHO[k.wanted_by] ?? k.wanted_by} wanted it: {k.wanted_why}</p>}
                  {open === k.id && (
                    <div className="mt-1 space-y-1.5 text-[11px]">
                      {k.risks.length > 0 && (
                        <ul className="list-disc pl-5">
                          {k.risks.map((r, i) => <li key={i} className={r.danger ? "text-red-400" : "text-orange-400"}>{r.file}: {r.what}</li>)}
                        </ul>
                      )}
                      {k.sites.length > 0 && <p className="text-muted">Websites it contacts: {k.sites.join(", ")}</p>}
                      {k.report && <pre className="whitespace-pre-wrap rounded-md border border-line bg-panel-2 p-2 font-sans">{k.report}</pre>}
                      {k.risks.some((r) => r.danger) && (
                        <div className="flex gap-2">
                          {k.locked ? (
                            <Button size="sm" onClick={async () => (await ask(`Allow "${k.name}"? The agents can then use it in any project.`)) && act(() => rpc("skills.review", { id: k.id, ok: true }), "Allowed").then(() => list.reload())}>Allow it</Button>
                          ) : (
                            <Button size="sm" variant="outline" onClick={() => act(() => rpc("skills.review", { id: k.id, ok: false }), "Locked").then(() => list.reload())}>Lock again</Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={reporting !== null}
                            title="Claude reads the skill's files (with no tools) and explains the warnings. Uses a little of your Claude usage."
                            onClick={() => (setReporting(k.id), act(() => rpc("skills.report", { id: k.id }), "Report ready").finally(() => (setReporting(null), list.reload())))}
                          >
                            {reporting === k.id ? "Claude is reading it…" : "Ask Claude if it's safe"}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
