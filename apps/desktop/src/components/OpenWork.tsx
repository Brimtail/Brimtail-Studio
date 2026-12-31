import { AppWindow } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useApp, useRpc } from "../lib/hooks";
import { Button } from "./ui";

type Target = { kind: "page"; path: string } | { kind: "server"; command: string } | null;

/** "Open it" on finished work: shows the page the task made in Web Preview, so you can try it before you answer. */
export function OpenWork({ taskId }: { taskId: string }) {
  const { project, go } = useApp();
  const act = useAction();
  const t = useRpc<Target>(project ? "preview.target" : null, { project_id: project?.id, task_id: taskId }, ["tasks"]);
  const target = t.data;
  if (!target) return null;
  const open = async () => {
    // A project with its own dev server opens on that page, where Start runs it.
    if (target.kind === "page" && !(await act(() => rpc("preview.open_page", { project_id: project!.id, path: target.path })))) return;
    go("preview");
  };
  return (
    <Button size="sm" onClick={open} title={target.kind === "page" ? `Shows ${target.path} in Web Preview` : `Opens Web Preview, where you start it with ${target.command}`}>
      <AppWindow size={13} /> Open it
    </Button>
  );
}
