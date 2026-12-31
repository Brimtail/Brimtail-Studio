// The setup checklist of a project: what to switch on and check, and why (domains/setup.ts).
import { Check } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useApp, useRpc } from "../lib/hooks";
import { Button, Card, cn } from "./ui";

export interface SetupItem { key: string; title: string; why: string; page?: string }

/** One step per line; ": " starts the reason (the last one on the line, when the title has one too). */
export const setupLines = (text: string) =>
  text.split(/\r?\n/).map((l) => l.replace(/^\s*([-*]|\d+[.)])\s+/, "").trim()).filter(Boolean).map((l) => {
    const sep = l.includes(" :: ") ? " :: " : ": ";
    const at = l.indexOf(sep);
    return at < 0 ? { title: l, why: "" } : { title: l.slice(0, at).trim(), why: l.slice(at + sep.length).trim() };
  });
// A title that has ": " itself is written with " :: ", so it comes back the same.
export const setupText = (items: SetupItem[]) => items.map((x) => (x.title.includes(": ") ? `${x.title} :: ${x.why}` : x.why ? `${x.title}: ${x.why}` : x.title)).join("\n");

export function SetupCard({ projectId }: { projectId: string }) {
  const act = useAction();
  const { go } = useApp();
  const st = useRpc<{ items: (SetupItem & { auto: boolean; done: boolean })[]; hidden: boolean }>("setup.get", { project_id: projectId }, ["projects", "team", "integrations", "preview"]);
  if (!st.data?.items.length) return null;
  const { items, hidden } = st.data;
  const done = items.filter((x) => x.done).length;
  const set = (patch: object) => act(() => rpc("setup.set", { project_id: projectId, ...patch })).then(st.reload);
  if (hidden)
    return (
      <div className="flex items-center justify-between rounded-md border border-line px-3 py-1.5 text-xs text-muted">
        <span>Setup list: {done} of {items.length} done</span>
        <Button size="sm" variant="ghost" onClick={() => set({ hidden: false })}>Show</Button>
      </div>
    );
  return (
    <Card title={`Set up this project: ${done} of ${items.length} done`} action={<Button size="sm" variant="ghost" onClick={() => set({ hidden: true })}>Hide</Button>}>
      <p className="mb-2 text-xs text-muted">Suggestions, so the project goes well. Skip what you don't need. Brimtail ticks off what it can see for itself.</p>
      <ul className="divide-y divide-line">
        {items.map((x) => (
          <li key={x.key} className="flex items-start gap-3 py-2">
            <button
              role="checkbox"
              aria-checked={x.done}
              aria-label={x.title}
              title={x.auto && x.done ? "Brimtail can see this is done" : x.done ? "Not done after all" : "Tick off"}
              disabled={x.auto && x.done}
              onClick={() => set({ key: x.key, done: !x.done })}
              className={cn("mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border", x.done ? "border-emerald-500 bg-emerald-500 text-white" : "border-line hover:border-accent")}
            >
              {x.done && <Check size={11} />}
            </button>
            <div className="min-w-0 flex-1">
              <div className={cn("text-[13px] font-medium", x.done && "text-muted")}>{x.title}</div>
              {x.why && <div className="text-xs text-muted">{x.why}</div>}
            </div>
            {x.page && x.page !== "projects" && !x.done && <Button size="sm" variant="ghost" onClick={() => go(x.page!)}>Open</Button>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
