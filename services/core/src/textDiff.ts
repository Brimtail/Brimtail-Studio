// Line diff for the Time Machine, the Live Workspace and artifact version comparison.
// Plain LCS over lines after trimming the common start and end; very large inputs fall back to
// "everything changed" rather than using a lot of memory.

export interface DiffLine {
  op: "=" | "+" | "-";
  text: string;
  /** Line number in the old text (for "=" and "-") and in the new text (for "=" and "+"). */
  a?: number;
  b?: number;
}

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** True when the texts were too large for a line-by-line diff. */
  coarse: boolean;
}

const MAX_CELLS = 4_000_000;

export function diffLines(oldText: string, newText: string): DiffResult {
  const A = oldText.replace(/\r\n/g, "\n").split("\n");
  const B = newText.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < A.length && start < B.length && A[start] === B[start]) start++;
  let endA = A.length;
  let endB = B.length;
  while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) {
    endA--;
    endB--;
  }
  const lines: DiffLine[] = [];
  for (let i = 0; i < start; i++) lines.push({ op: "=", text: A[i], a: i + 1, b: i + 1 });
  const midA = A.slice(start, endA);
  const midB = B.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  let coarse = false;
  if (n * m > MAX_CELLS) {
    coarse = true;
    midA.forEach((t, i) => lines.push({ op: "-", text: t, a: start + i + 1 }));
    midB.forEach((t, j) => lines.push({ op: "+", text: t, b: start + j + 1 }));
  } else {
    // dp[i][j] = LCS length of midA[i..] and midB[j..]
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        dp[i * w + j] = midA[i] === midB[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        lines.push({ op: "=", text: midA[i], a: start + i + 1, b: start + j + 1 });
        i++;
        j++;
      } else if (j < m && (i >= n || dp[i * w + j + 1] >= dp[(i + 1) * w + j])) {
        lines.push({ op: "+", text: midB[j], b: start + j + 1 });
        j++;
      } else {
        lines.push({ op: "-", text: midA[i], a: start + i + 1 });
        i++;
      }
    }
  }
  for (let k = 0; k < A.length - endA; k++) lines.push({ op: "=", text: A[endA + k], a: endA + k + 1, b: endB + k + 1 });
  return { lines, added: lines.filter((l) => l.op === "+").length, removed: lines.filter((l) => l.op === "-").length, coarse };
}

/** Keeps only changed lines plus `context` unchanged lines around them; gaps become one "…" marker (op "=", no numbers). */
export function compactDiff(d: DiffResult, context = 3): DiffLine[] {
  const keep = new Array(d.lines.length).fill(false);
  d.lines.forEach((l, i) => {
    if (l.op !== "=") for (let k = Math.max(0, i - context); k <= Math.min(d.lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: DiffLine[] = [];
  let gap = false;
  d.lines.forEach((l, i) => {
    if (keep[i]) {
      out.push(l);
      gap = false;
    } else if (!gap) {
      out.push({ op: "=", text: "…" });
      gap = true;
    }
  });
  return out;
}
