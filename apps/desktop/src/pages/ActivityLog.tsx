import { useState } from "react";
import type { ActivityLog } from "@brimtail/shared-types";
import { fmtTime, useApp, useRpc } from "../lib/hooks";
import { Badge, Button, Empty, Input, PageHeader, Select, agentTone } from "../components/ui";

export default function ActivityPage() {
  const { project } = useApp();
  const [scope, setScope] = useState<"project" | "all">("project");
  const [actor, setActor] = useState("");
  const [q, setQ] = useState("");
  const filters = { project_id: scope === "project" ? project?.id : undefined, actor: actor || undefined, query: q };

  return (
    <div>
      <PageHeader
        title="Activity Logs"
        subtitle="Audit trail of every change and every agent tool call, including denied ones."
        actions={
          <>
            <Input className="w-48" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
            <Select className="w-32" value={actor} onChange={(e) => setActor(e.target.value)}>
              <option value="">Everyone</option><option value="user">You</option><option value="codex">Codex</option><option value="claude">Claude</option><option value="system">System</option>
            </Select>
            <Select className="w-36" value={scope} onChange={(e) => setScope(e.target.value as any)}>
              <option value="project">This project</option><option value="all">All projects</option>
            </Select>
          </>
        }
      />
      <div className="p-4">
        {scope === "project" && !project ? <Empty title="Select a project" /> :
          <ActivityResults key={JSON.stringify(filters)} filters={filters} />}
      </div>
    </div>
  );
}

const PAGE_SIZE = 500;

function ActivityResults({ filters }: { filters: Record<string, unknown> }) {
  const [history, setHistory] = useState<number[]>([]);
  const before = history.at(-1);
  return <ActivityTable key={before ?? "latest"} params={{ ...filters, before_id: before, limit: PAGE_SIZE + 1 }}
    newer={history.length ? () => setHistory(history.slice(0, -1)) : undefined}
    older={(id) => setHistory([...history, id])} />;
}

function ActivityTable({ params, newer, older }: {
  params: Record<string, unknown>; newer?: () => void; older: (id: number) => void;
}) {
  const logs = useRpc<ActivityLog[]>("activity.list", params, ["activity"]);
  const rows = (logs.data ?? []).slice(0, PAGE_SIZE);
  return (
    <>
      <div className="mb-3 flex items-center gap-2">
        {newer && <Button size="sm" onClick={newer}>Newer entries</Button>}
        {(logs.data?.length ?? 0) > PAGE_SIZE &&
          <Button size="sm" onClick={() => older(rows[PAGE_SIZE - 1].id)}>Older entries</Button>}
        {logs.error && <span role="alert">{logs.error} <Button size="sm" onClick={logs.reload}>Retry</Button></span>}
      </div>
      {logs.loading ? <span role="status">Loading activity…</span> : !logs.data ? null :
        rows.length === 0 ? <Empty title="No activity" /> : (
          <table className="w-full text-xs">
            <thead className="text-left text-[11px] uppercase tracking-wide text-muted">
              <tr className="border-b border-line">{["Time", "Actor", "Action", "Target", "Details"].map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id} className="border-b border-line/60 align-top">
                  <td className="whitespace-nowrap px-2 py-1.5 text-muted" title={l.created_at}>{fmtTime(l.created_at)}</td>
                  <td className="px-2 py-1.5"><Badge tone={agentTone(l.actor)}>{l.actor_name ?? l.actor}</Badge></td>
                  <td className="px-2 py-1.5 font-mono">{l.action}{l.details?.ok === false && <Badge tone="red" className="ml-1.5">denied: {String(l.details.error)}</Badge>}</td>
                  <td className="px-2 py-1.5 font-mono text-muted">{l.target_type ? `${l.target_type}:${l.target_id}` : ""}</td>
                  <td className="px-2 py-1.5 font-mono text-[11px] text-muted break-all">{Object.keys(l.details).length ? JSON.stringify(l.details) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </>
  );
}
