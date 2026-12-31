// Settings: the small AI model behind search by meaning, and adding it when it was skipped.
import { useState } from "react";
import type { SearchAi } from "@brimtail/shared-types";
import { rpc } from "../lib/api";
import { useAction, useRpc } from "../lib/hooks";
import { Badge, Button, Card, Modal } from "./ui";

export function SearchAiCard() {
  const ai = useRpc<SearchAi>("search_ai.get", {}, ["memories"]);
  const act = useAction();
  const [asking, setAsking] = useState(false);
  const d = ai.data;
  if (!d) return null;
  const link = <button className="text-accent hover:underline" onClick={() => act(() => rpc("search_ai.open"))}>{d.page.replace("https://", "")}</button>;
  const size = `${Math.round(d.size / 1024 / 1024)} MB`;
  return (
    <Card title="Search AI" action={<Badge tone={d.available ? "green" : "gray"}>{d.available ? "On" : "Not added"}</Badge>}>
      <p className="text-xs text-muted">
        {d.available ? "Agents find memories by meaning, not only by the same words." : "Agents can search memories, but only by matching words. With the search AI they also find memories that say the same thing in a different way."} It runs on this PC: {d.model} by BAAI.
      </p>
      {d.error && <p className="mt-2 text-xs text-red-400">{d.error}</p>}
      {d.progress !== null ? (
        <div className="mt-3">
          <div className="h-1.5 overflow-hidden rounded-full bg-hover"><div className="h-full bg-accent transition-[width]" style={{ width: `${d.progress}%` }} /></div>
          <p className="mt-1 text-[11px] text-muted">Adding it… {d.progress}%</p>
        </div>
      ) : (
        !d.available && <Button className="mt-3" size="sm" variant="primary" onClick={() => setAsking(true)}>Add the search AI ({size})</Button>
      )}
      <Modal open={asking} onClose={() => setAsking(false)} title="Add the search AI?" footer={<><Button variant="ghost" onClick={() => setAsking(false)}>Cancel</Button><Button variant="primary" onClick={() => (setAsking(false), act(() => rpc<SearchAi>("search_ai.install")).then((r) => r && ai.setData(r)))}>Download and add</Button></>}>
        <div className="space-y-2 text-[13px]">
          <p>This downloads <b>{d.model}</b> ({size}) by BAAI, MIT license, from {link}.</p>
          <p className="text-xs text-muted">Brimtail checks that it's exactly the right file. It then runs on this PC, also without internet, and doesn't send your memories anywhere.</p>
        </div>
      </Modal>
    </Card>
  );
}
