// Settings, Credits and licenses: whose software is in Brimtail, and under which license.
import { useEffect, useState } from "react";
import credits from "../assets/credits.json";
import { rpc } from "../lib/api";
import { useAction } from "../lib/hooks";
import { Button, Input, Modal } from "./ui";

const Page = ({ url }: { url: string }) => {
  const act = useAction();
  return /^https:\/\//.test(url) ? <button className="break-all text-left text-accent hover:underline" onClick={() => act(() => rpc("credits.open", { url }))}>{url.replace("https://", "")}</button> : null;
};

export function Credits({ version }: { version?: string }) {
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const [text, setText] = useState<{ title: string; body: string } | null>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) return setText(null);
    void import("../../../../THIRD-PARTY-LICENSES.txt?raw").then((m) => setText({ title: "Full license texts", body: m.default }));
  }, [full]);
  const own = () => void import("../../../../LICENSE?raw").then((m) => setText({ title: "Brimtail Studio's license", body: m.default }));
  const list = credits.others.filter((x) => `${x.name} ${x.by} ${x.license}`.toLowerCase().includes(find.trim().toLowerCase()));
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>Credits and licenses</Button>
      <Modal
        open={open}
        onClose={() => (setOpen(false), setFull(false), setText(null))}
        wide
        title={text?.title ?? "Credits and licenses"}
        footer={text ? <Button onClick={() => (setFull(false), setText(null))}>Back</Button> : <Button onClick={() => setFull(true)}>Show all license texts</Button>}
      >
        {text ? (
          <pre className="prose-pre whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted">{text.body}</pre>
        ) : (
          <div className="space-y-4 text-[13px]">
            <div className="rounded-lg border border-line p-3">
              <div className="flex items-center justify-between gap-2"><b>Brimtail Studio {version}</b><Button size="sm" variant="ghost" onClick={own}>Read the license</Button></div>
              <p className="mt-0.5 text-xs text-muted">By Brimtail. MIT License with the Commons Clause: use it, change it and share it for free, but don't sell it.</p>
            </div>
            <div>
              <h3 className="mb-1.5 font-medium">The main parts</h3>
              <div className="divide-y divide-line rounded-lg border border-line">
                {credits.main.map((x) => (
                  <div key={x.name} className="p-3 text-xs">
                    <div className="flex justify-between gap-3"><b className="text-[13px]">{x.name} <span className="font-normal text-muted">{x.version}</span></b><span className="text-right text-muted">{x.license}</span></div>
                    <p className="mt-0.5 text-muted">{x.what} By {x.by}.</p>
                    <Page url={x.url} />
                  </div>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-1.5 flex items-center gap-3"><h3 className="flex-1 font-medium">Everything else ({credits.others.length})</h3><div className="w-52"><Input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search" /></div></div>
              <div className="max-h-72 divide-y divide-line overflow-auto rounded-lg border border-line text-xs">
                {list.map((x) => (
                  <div key={`${x.name}@${x.version}`} className="px-3 py-2">
                    <div className="flex justify-between gap-3"><span><b>{x.name}</b> <span className="text-muted">{x.version}</span></span><span className="text-right text-muted">{x.license}</span></div>
                    {x.by && <div className="text-muted">{x.by}</div>}
                    <Page url={x.url} />
                  </div>
                ))}
                {!list.length && <p className="p-3 text-muted">Nothing found.</p>}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
