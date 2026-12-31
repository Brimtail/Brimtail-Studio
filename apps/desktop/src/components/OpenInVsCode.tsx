// Opens a project file (or the whole project folder) in VS Code, through its `code` command.
import { Code2 } from "lucide-react";
import { rpc } from "../lib/api";
import { useAction, useApp } from "../lib/hooks";
import { Button } from "./ui";

export function OpenInVsCode({ path, line, text = "Open in VS Code" }: { path?: string; line?: number; text?: string }) {
  const { project } = useApp();
  const act = useAction();
  if (!project?.root_path) return null;
  return (
    <Button size="sm" variant="ghost" title={path ? `Open ${path} in VS Code` : "Open the project folder in VS Code"} onClick={() => act(() => rpc("system.open_in_vscode", { project_id: project.id, path, line }))}>
      <Code2 size={13} /> {text}
    </Button>
  );
}
