import { useState } from "react";
import type { AgentId, CustomTool } from "@brimtail/shared-types";
import { useApp } from "../lib/hooks";
import { Badge, Button, Card, Field, Input, PageHeader, Textarea, Toggle, agentTone, ask } from "../components/ui";
import Bridges from "../components/Bridges";

export default function IntegrationsPage() {
  return (
    <div>
      <PageHeader title="Integrations" subtitle="Apps the agents can work with. Everything is off until you switch it on." />
      <div className="space-y-5 p-6">
        <Bridges />
        <YourTools />
      </div>
    </div>
  );
}

const NL = String.fromCharCode(10);
const BLANK: CustomTool = { name: "", command: "", args: [], description: "", agents: ["claude", "codex"], enabled: true };

/**
 * Any app with an MCP server: you add how to start it, and the agents you pick get it in their
 * automatic runs (pre-approved, since you added it). Its description teaches Brimtail what it's for.
 */
function YourTools() {
  const { settings, updateSettings } = useApp();
  const tools = settings?.custom_tools ?? [];
  const [f, setF] = useState<CustomTool | null>(null);
  const [argsText, setArgsText] = useState("");
  const save = (next: CustomTool[]) => updateSettings({ custom_tools: next });
  const edit = (t: CustomTool) => {
    setF(t);
    setArgsText(t.args.join(NL));
  };
  const valid = f && /^[A-Za-z0-9_-]{1,40}$/.test(f.name) && f.command.trim() && f.name.toLowerCase() !== "brimtail-studio";
  const commit = () => {
    if (!f || !valid) return;
    const t = { ...f, args: argsText.split(NL).map((x) => x.trim()).filter(Boolean) };
    save([...tools.filter((x) => x.name !== t.name), t]);
    setF(null);
  };
  return (
    <Card
      title="Your tools"
      action={!f && <Button size="sm" onClick={() => edit({ ...BLANK })}>Add a tool</Button>}
    >
      <p className="mb-3 text-xs text-muted">
        Connect any app that has an MCP server (a database, Figma, Unity, a browser tool…). The agents you pick get it in their <b>automatic runs</b>, already approved because you added it.
        Describe what it does: Brimtail uses that to learn who can do what. Only add tools you trust: they run on your PC as you.
      </p>
      {tools.length === 0 && !f && <p className="text-xs text-muted">None yet.</p>}
      <div className="space-y-2">
        {tools.map((t) => (
          <div key={t.name} className="flex items-center gap-2 rounded-md border border-line px-3 py-2 text-xs">
            <Toggle checked={t.enabled} onChange={(v) => save(tools.map((x) => (x.name === t.name ? { ...x, enabled: v } : x)))} />
            <span className="font-mono font-semibold">{t.name}</span>
            <span className="min-w-0 flex-1 truncate text-muted" title={`${t.command} ${t.args.join(" ")}`}>{t.description || `${t.command} ${t.args.join(" ")}`}</span>
            {t.agents.map((a) => <Badge key={a} tone={agentTone(a)}>{a === "claude" ? "Claude" : "Codex"}</Badge>)}
            <Button size="sm" variant="ghost" onClick={() => edit(t)}>Edit</Button>
            <Button size="sm" variant="ghost" className="text-red-400" onClick={async () => (await ask(`Remove ${t.name}?`)) && save(tools.filter((x) => x.name !== t.name))}>Remove</Button>
          </div>
        ))}
      </div>
      {f && (
        <div className="mt-3 grid grid-cols-2 gap-3 rounded-md border border-line p-3">
          <Field label="Name (letters, digits, - and _)"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.trim() })} placeholder="figma" /></Field>
          <Field label="Command that starts it"><Input className="font-mono" value={f.command} onChange={(e) => setF({ ...f, command: e.target.value })} placeholder="npx" /></Field>
          <Field label="Arguments (one per line)"><Textarea className="min-h-20 font-mono text-xs" value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder={`-y${NL}some-mcp-server`} /></Field>
          <Field label="What it does (one sentence)"><Textarea className="min-h-20 text-xs" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Reads and edits Figma designs." /></Field>
          <div className="col-span-2 flex items-center gap-4 text-xs">
            <span className="text-muted">Give it to:</span>
            {(["claude", "codex"] as AgentId[]).map((a) => (
              <label key={a} className="flex items-center gap-1.5">
                <input type="checkbox" className="accent-[var(--color-accent)]" checked={f.agents.includes(a)} onChange={(e) => setF({ ...f, agents: e.target.checked ? [...f.agents, a] : f.agents.filter((x) => x !== a) })} />
                {a === "claude" ? "Claude" : "Codex"}
              </label>
            ))}
            <div className="flex-1" />
            <Button size="sm" variant="ghost" onClick={() => setF(null)}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={!valid} onClick={commit}>Save</Button>
          </div>
        </div>
      )}
    </Card>
  );
}
