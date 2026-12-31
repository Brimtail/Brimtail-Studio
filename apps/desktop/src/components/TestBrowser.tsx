// What the agents' own test browser shows right now: a small live picture per agent. It runs inside
// Brimtail, keeps nothing, and has nothing to do with the browsers on this PC.
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Modal, agentTone } from "./ui";

interface View { agent: "claude" | "codex"; name: string; title: string; url: string; width: number; height: number; doing: string; used_at: string; picture: string | null }

export function TestBrowserViews({ compact }: { compact?: boolean }) {
  const { project } = useApp();
  const act = useAction();
  const st = useRpc<{ available: boolean; views: View[] }>(project ? "browser.status" : null, { project_id: project?.id }, ["browser", "halt"]);
  const [big, setBig] = useState<string | null>(null);
  const views = st.data?.views ?? [];
  const live = views.length > 0;
  // A moving picture while a page is open; nothing is asked for otherwise.
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => document.visibilityState === "visible" && st.reload(), 1500);
    return () => clearInterval(t);
  }, [live, st.reload]);
  if (!live) return null;
  const shown = views.find((v) => v.agent === big);
  return (
    <div className="flex shrink-0 gap-3 overflow-x-auto border-b border-line bg-panel-2/40 px-4 py-2">
      {views.map((v) => (
        <div key={v.agent} className="flex min-w-0 items-center gap-3 rounded-md border border-line bg-panel p-2">
          <button title="Show it larger" onClick={() => setBig(v.agent)} className="shrink-0 overflow-hidden rounded border border-line bg-white">
            {v.picture ? <img src={v.picture} alt={`${v.name}'s test browser`} style={{ height: compact ? 72 : 120 }} /> : <div className="grid place-items-center text-[11px] text-zinc-500" style={{ height: compact ? 72 : 120, width: 120 }}>Loading</div>}
          </button>
          <div className="min-w-0 max-w-64 text-xs">
            <div className="flex items-center gap-1.5"><Badge tone={agentTone(v.agent)}>{v.name}</Badge><span className="text-muted">is testing</span></div>
            <div className="mt-1 truncate font-medium">{v.title || v.url}</div>
            <div className="truncate text-muted">{v.url} · {v.width} x {v.height}</div>
            {v.doing && <div className="truncate text-muted">{v.doing}</div>}
          </div>
          <Button size="icon" variant="ghost" title="Close this test page (the agent can open it again)" onClick={() => act(() => rpc("browser.close", { project_id: project!.id, agent: v.agent })).then(() => st.reload())}><X size={13} /></Button>
        </div>
      ))}
      <Modal wide open={!!shown} onClose={() => setBig(null)} title={shown ? `${shown.name}'s test browser: ${shown.title || shown.url}` : ""}>
        {shown?.picture && <img src={shown.picture} alt="" className="mx-auto max-h-[58vh] rounded border border-line" />}
        <p className="text-center text-xs text-muted">You're only watching. It runs inside Brimtail and is wiped when the agent is done.</p>
      </Modal>
    </div>
  );
}
