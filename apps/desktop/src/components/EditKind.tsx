// Edit a kind of project right from the New project screen: its name, setup list and rules
// (the same rule set as on the Rules page). Built-in kinds can always go back to the original.
import { useEffect, useState } from "react";
import { Plus, RotateCcw } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useRpc } from "../lib/hooks";
import { SectionList, type Section } from "../pages/Rules";
import { setupLines, setupText, type SetupItem } from "./Setup";
import { Button, Field, Input, Modal, Textarea, ask } from "./ui";

interface Full { name: string; description: string; builtin: boolean; sections: Section[]; setup: SetupItem[] }
interface Draft { name: string; description: string; sections: Section[]; setup: string }

export function EditKind({ id, projects, onClose }: { id: string; projects: number; onClose: () => void }) {
  const act = useAction();
  const isBase = id === "rs_base";
  const set = useRpc<Full>("rules.get", { id });
  const [f, setF] = useState<Draft | null>(null);
  useEffect(() => {
    if (set.data && !f) setF({ name: set.data.name, description: set.data.description, sections: set.data.sections, setup: setupText(set.data.setup) });
  }, [set.data, f]);
  if (!set.data || !f) return <Modal open onClose={onClose} title="Edit" wide><p className="text-xs text-muted">{set.error ?? "Loading..."}</p></Modal>;
  const cur = set.data;
  const dirty = JSON.stringify(f) !== JSON.stringify({ name: cur.name, description: cur.description, sections: cur.sections, setup: setupText(cur.setup) });
  const close = async () => (!dirty || (await ask("Close without saving? Your changes here are lost."))) && onClose();
  const save = () => act(() => rpc("rules.save_kind", { id, name: f.name, description: f.description, sections: f.sections, setup: setupLines(f.setup) }), "Saved: the agents get the new rules now").then((r) => r && onClose());
  const reset = async () => (await ask(`Put "${cur.name}" back the way Brimtail made it? Your changes to its name, rules and setup list are lost.`)) && act(() => rpc("rules.reset", { id }), "Back to the original").then((r) => r && onClose());
  return (
    <Modal
      open
      wide
      onClose={() => void close()}
      title={isBase ? "Edit the shared rules (Base)" : `Edit: ${cur.name}`}
      footer={
        <>
          {cur.builtin && <Button variant="ghost" className="mr-auto" onClick={reset}><RotateCcw size={13} /> Put back the original</Button>}
          <Button variant="ghost" onClick={() => void close()}>Cancel</Button>
          <Button variant="primary" disabled={!dirty || !f.name.trim()} onClick={save}>Save</Button>
        </>
      }
    >
      <p className="rounded-md border border-line p-2.5 text-xs text-muted">
        {isBase ? "These rules are in every kind of project, so a change here counts for all your projects." : projects ? `${projects} project${projects === 1 ? " uses" : "s use"} this kind now. Your changes count for ${projects === 1 ? "it" : "them"} too.` : "No project uses this kind yet. Your changes count for every project you make with it."}
      </p>
      {!isBase && (
        <>
          <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="What it's for"><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        </>
      )}
      <Field label="Setup list" hint={`One step per line. After a colon and a space you can say why.${isBase ? "" : " The shared steps are always added."}`}>
        <Textarea className="min-h-40 text-xs" value={f.setup} onChange={(e) => setF({ ...f, setup: e.target.value })} />
      </Field>
      <div className="flex items-center justify-between pt-1">
        <b className="text-xs">Rules{isBase ? "" : " (the shared Base rules are always included)"}</b>
        <Button size="sm" variant="ghost" onClick={() => setF({ ...f, sections: [...f.sections, { key: "", title: "New section", body: "- " }] })}><Plus size={13} /> Add section</Button>
      </div>
      <SectionList sections={f.sections} onChange={(sections) => setF({ ...f, sections })} />
    </Modal>
  );
}
