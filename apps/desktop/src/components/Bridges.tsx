// Integrations → Bridges: Blender and Roblox Studio, run by Brimtail and offered to the agents with
// your rules (docs/BRIDGES.md). Off by default, for the PC and per project.
import { useState } from "react";
import { Plug, PlugZap } from "lucide-react";
import { rpc } from "../lib/api";
import { fmtTime, useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Field, Input, Toggle } from "./ui";

interface Bridge {
  name: "blender" | "roblox";
  label: string;
  enabled: boolean;
  command: string;
  args: string[];
  connected: boolean;
  connected_at: string | null;
  error: string | null;
  tools: { name: string; kind: string; reason: string | null }[];
  on_for_project?: boolean;
  rojo_dir?: string | null;
  rojo?: { running: boolean; dir?: string; listening?: boolean; port?: number | null; log?: string[]; project_id?: string };
}

const KIND: Record<string, [string, string]> = {
  look: ["Looks", "green"],
  docs: ["Docs only", "green"],
  change: ["Locks its area", "blue"],
  asset_insert: ["Free assets, checked", "blue"],
  asset_search: ["Free only", "blue"],
  upload: ["Own models only", "blue"],
  turn: ["Takes turns", "purple"],
  playtest: ["Takes turns", "purple"],
  save: ["Saves, never publishes", "purple"],
  blocked: ["Blocked", "red"],
};

const HOW: Record<string, string> = {
  blender: "Open Blender, then in the 3D view's side panel (N) → MCP, press Start Server. Brimtail then runs uvx mcp-for-blender and connects to it.",
  roblox: "Open your place in Roblox Studio with its MCP server on (Assistant → MCP Ready). Brimtail runs Roblox's mcp.bat and connects to it.",
};

export default function Bridges() {
  const { project } = useApp();
  const st = useRpc<{ bridges: Bridge[]; assets: { id: string; asset_id: string; name: string; inserted_by: string; inserted_at: string }[] }>("bridges.status", { project_id: project?.id }, ["integrations"]);
  return (
    <Card title="Bridges: Blender and Roblox Studio">
      <p className="mb-3 text-xs text-muted">
        Brimtail runs each app's MCP server itself and gives its tools to both agents with your rules: looking is always allowed, changes lock their area, playtest/camera/save take turns,
        nothing is published or sent to Roblox except saving, the agents' own model uploads, free assets and the docs. Blender's prompts stay empty and its telemetry is off.
        Off by default: turn a bridge on here, then for each project that should use it.
      </p>
      <div className="grid grid-cols-2 gap-4">
        {(st.data?.bridges ?? []).map((b) => (
          <BridgeCard key={b.name} b={b} reload={st.reload} />
        ))}
      </div>
      {(st.data?.assets ?? []).length > 0 && (
        <div className="mt-3 rounded-md border border-yellow-500/30 bg-yellow-500/10 p-2 text-xs">
          <b>Outside assets waiting for a script check</b> (the game can't be saved until they're checked):
          <ul className="mt-1 list-disc pl-5">
            {st.data!.assets.map((a) => <li key={a.id}>{a.name || a.asset_id}, inserted by {a.inserted_by} {fmtTime(a.inserted_at)}</li>)}
          </ul>
        </div>
      )}
      {!project && <p className="mt-2 text-xs text-muted">Open a project to choose whether its agents get the bridges.</p>}
      {project && (
        <p className="mt-2 text-[11px] text-muted">
          If you also added Blender or Roblox under Your tools, remove them there: tools added there go straight to the agents without these rules.
        </p>
      )}
    </Card>
  );
}

function BridgeCard({ b, reload }: { b: Bridge; reload: () => void }) {
  const { project, toast } = useApp();
  const act = useAction();
  const [showTools, setShowTools] = useState(false);
  const [rojo, setRojo] = useState<string | null>(null);
  const allowed = b.tools.filter((t) => t.kind !== "blocked").length;
  return (
    <div className="rounded-md border border-line p-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="flex-1 font-medium">{b.label}</span>
        {b.enabled && (b.connected ? <Badge tone="green">connected</Badge> : <Badge>{b.error ? "not connected" : "not started"}</Badge>)}
        <Toggle checked={b.enabled} onChange={(v) => act(() => rpc("bridges.set", { name: b.name, enabled: v }), v ? `${b.label} bridge on` : `${b.label} bridge off`).then(reload)} />
      </div>
      <p className="mb-2 text-[11px] text-muted">{HOW[b.name]}</p>
      {b.enabled && (
        <>
          <div className="mb-2 flex flex-wrap gap-2">
            {b.connected ? (
              <Button size="sm" variant="ghost" onClick={() => act(() => rpc("bridges.disconnect", { name: b.name }), "Disconnected").then(reload)}><Plug size={12} /> Disconnect</Button>
            ) : (
              <Button size="sm" onClick={() => act(() => rpc<{ tools: number }>("bridges.connect", { name: b.name }), `Connected to ${b.label}`).then(reload)}><PlugZap size={12} /> Connect now</Button>
            )}
            {project && (
              <label className="flex items-center gap-2 text-xs">
                <Toggle checked={!!b.on_for_project} onChange={(v) => act(() => rpc("bridges.project", { project_id: project.id, name: b.name, on: v }), v ? `${project.name} gets ${b.label}` : `${project.name} no longer gets ${b.label}`).then(reload)} />
                On for {project.name}
              </label>
            )}
          </div>
          {b.error && <p className="mb-2 text-[11px] text-red-400">{b.error}</p>}
          {b.connected && (
            <button className="text-[11px] text-accent hover:underline" onClick={() => setShowTools(!showTools)}>
              {allowed} of {b.tools.length} tools allowed {showTools ? "▴" : "▾"}
            </button>
          )}
          {showTools && (
            <div className="mt-1 max-h-64 overflow-auto rounded border border-line">
              {b.tools.map((t) => (
                <div key={t.name} className="flex items-center gap-2 border-b border-line px-2 py-1 text-[11px]" title={t.reason ?? ""}>
                  <span className="flex-1 font-mono">{t.name}</span>
                  <Badge tone={KIND[t.kind]?.[1] ?? "gray"}>{KIND[t.kind]?.[0] ?? t.kind}</Badge>
                </div>
              ))}
            </div>
          )}
          {b.name === "roblox" && project && b.on_for_project && (
            <Field label="Rojo folder (scripts as files; leave empty to edit scripts in Studio)">
              <div className="flex gap-1">
                <Input placeholder="C:\Users\you\Games\MyGame" value={rojo ?? b.rojo_dir ?? ""} onChange={(e) => setRojo(e.target.value)} />
                <Button size="sm" onClick={() => act(() => rpc<{ created: boolean }>("bridges.rojo", { project_id: project.id, dir: (rojo ?? b.rojo_dir ?? "").trim() || null })).then((r) => r && toast(r.created ? "Rojo folder saved. Brimtail made its default.project.json and script folders" : "Rojo folder saved", "success")).then(reload)}>Save</Button>
              </div>
            </Field>
          )}
          {b.name === "roblox" && project && b.on_for_project && b.rojo_dir && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              {b.rojo?.running ? (
                <>
                  <Badge tone={b.rojo.listening ? "green" : "yellow"}>{b.rojo.listening ? `Rojo running on port ${b.rojo.port ?? 34872}` : "Rojo starting…"}</Badge>
                  <Button size="sm" variant="ghost" onClick={() => act(() => rpc("bridges.rojo_stop"), "Rojo stopped").then(reload)}>Stop Rojo</Button>
                  {b.rojo.dir !== b.rojo_dir && <span className="text-yellow-400">(running for another folder: {b.rojo.dir})</span>}
                </>
              ) : (
                <Button size="sm" onClick={() => act(() => rpc("bridges.rojo_start", { project_id: project.id }), "Rojo started").then(reload)}>Start Rojo</Button>
              )}
              <span className="text-muted">Then press Connect in Studio's Rojo panel. Brimtail stops Rojo when it closes.</span>
              {b.rojo?.log?.some((l) => /error|couldn't|stopped/i.test(l)) && <pre className="mt-1 w-full whitespace-pre-wrap rounded border border-line p-1 text-[11px] text-red-400">{b.rojo.log.slice(-4).join(String.fromCharCode(10))}</pre>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
