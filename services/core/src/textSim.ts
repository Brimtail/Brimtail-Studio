// Plain word-overlap similarity (local, no model).
const STOP = new Set("the and for with that this from are was were has have had not but you your our its into than then they them their there what when which will would should could about after before also only just more most other some such very use used using can each been being any all".split(" "));

export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

/** Share of words in common (Jaccard), 0-1. */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}


/** File names and paths mentioned in a text ("src/history.py", "report.py"), lower-cased. */
export function fileRefs(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/[\w./\\-]*\w\.(?:py|ts|tsx|js|jsx|mjs|json|md|rs|toml|yml|yaml|html|css|lua|cs|cpp|c|h|go|java|rb|sh|ps1|sql|txt|blend|rbxl)\b/gi))
    out.add(m[0].toLowerCase().replace(/\\/g, "/").split("/").pop()!);
  return out;
}

/** Both mention files, and not one in common: they're about different things, whatever the wording. */
export function differentFiles(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  for (const f of a) if (b.has(f)) return false;
  return true;
}
