// Read-only line diff (from the core's textDiff): red = removed, green = added, "…" = unchanged lines hidden.
import { cn } from "./ui";

export interface DiffLine { op: "=" | "+" | "-"; text: string; a?: number; b?: number }

export function DiffView({ lines, empty = "No differences." }: { lines: DiffLine[]; empty?: string }) {
  if (!lines.length || lines.every((l) => l.op === "=")) return <p className="p-4 text-xs text-muted">{empty}</p>;
  return (
    <div className="overflow-auto font-mono text-[12px] leading-[1.55]">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((l, i) =>
            l.op === "=" && l.text === "…" && l.a === undefined ? (
              <tr key={i}><td colSpan={4} className="bg-panel-2/60 px-3 py-0.5 text-center text-[11px] text-muted">⋯ unchanged lines</td></tr>
            ) : (
              <tr key={i} className={cn(l.op === "+" && "bg-emerald-500/10", l.op === "-" && "bg-red-500/10")}>
                <td className="w-10 select-none px-2 text-right text-muted/70">{l.a ?? ""}</td>
                <td className="w-10 select-none px-2 text-right text-muted/70">{l.b ?? ""}</td>
                <td className={cn("w-4 select-none text-center", l.op === "+" ? "text-emerald-400" : l.op === "-" ? "text-red-400" : "text-muted/50")}>{l.op === "=" ? "" : l.op}</td>
                <td className="whitespace-pre-wrap break-all pr-3">{l.text || " "}</td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
