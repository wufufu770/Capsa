/**
 * Minimal unified diff for approval previews (no external dependency).
 *
 * Line-based LCS with a bounded DP table: identical prefix/suffix lines are
 * trimmed first, and pathological inputs (two huge, completely different files)
 * degrade to a delete-all/add-all block instead of allocating a giant table.
 * Output is capped and honestly marked when truncated.
 */
export interface UnifiedDiffOptions {
  /** Context lines around each change (default 3). */
  context?: number;
  /** Max output lines including headers (default 240). */
  maxLines?: number;
  oldLabel?: string;
  newLabel?: string;
}

type OpKind = "ctx" | "del" | "add";

interface Op {
  kind: OpKind;
  text: string;
  oldNo: number;
  newNo: number;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Cap for the LCS table (cells). Above this the middle becomes a replace block. */
const MAX_DP_CELLS = 1_000_000;

function middleOps(a: string[], b: string[], oldBase: number, newBase: number): Op[] {
  const n = a.length;
  const m = b.length;
  const ops: Op[] = [];
  if (n === 0 && m === 0) return ops;
  if (n === 0 || m === 0 || n * m > MAX_DP_CELLS) {
    for (let i = 0; i < n; i += 1) ops.push({ kind: "del", text: a[i]!, oldNo: oldBase + i + 1, newNo: newBase + 1 });
    for (let j = 0; j < m; j += 1) ops.push({ kind: "add", text: b[j]!, oldNo: oldBase + n + 1, newNo: newBase + j + 1 });
    return ops;
  }
  // lcs[i*(m+1)+j] = LCS length of a[i:] and b[j:].
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "ctx", text: a[i]!, oldNo: oldBase + i + 1, newNo: newBase + j + 1 });
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      ops.push({ kind: "del", text: a[i]!, oldNo: oldBase + i + 1, newNo: newBase + j + 1 });
      i += 1;
    } else {
      ops.push({ kind: "add", text: b[j]!, oldNo: oldBase + i + 1, newNo: newBase + j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", text: a[i]!, oldNo: oldBase + i + 1, newNo: newBase + j + 1 });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "add", text: b[j]!, oldNo: oldBase + i + 1, newNo: newBase + j + 1 });
    j += 1;
  }
  return ops;
}

function hunkHeader(ops: readonly Op[]): string {
  const first = ops[0]!;
  const oldCount = ops.filter((o) => o.kind !== "add").length;
  const newCount = ops.filter((o) => o.kind !== "del").length;
  const oldStart = oldCount === 0 ? first.oldNo - 1 : first.oldNo;
  const newStart = newCount === 0 ? first.newNo - 1 : first.newNo;
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

/** Render a unified diff (empty string when the texts are identical). */
export function unifiedDiff(oldText: string, newText: string, opts: UnifiedDiffOptions = {}): string {
  if (oldText === newText) return "";
  const context = Math.max(0, opts.context ?? 3);
  const maxLines = Math.max(8, opts.maxLines ?? 240);
  const a = splitLines(oldText);
  const b = splitLines(newText);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const ops: Op[] = [];
  for (let i = 0; i < start; i += 1) ops.push({ kind: "ctx", text: a[i]!, oldNo: i + 1, newNo: i + 1 });
  ops.push(...middleOps(a.slice(start, endA), b.slice(start, endB), start, start));
  for (let k = 0; k < a.length - endA; k += 1) {
    ops.push({ kind: "ctx", text: a[endA + k]!, oldNo: endA + k + 1, newNo: endB + k + 1 });
  }

  // Group changed ops into hunks with context, merging when they overlap.
  const ranges: { from: number; to: number }[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind === "ctx") continue;
    const from = Math.max(0, i - context);
    const to = Math.min(ops.length, i + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  }

  const out: string[] = [`--- a/${opts.oldLabel ?? "file"}`, `+++ b/${opts.newLabel ?? "file"}`];
  for (const range of ranges) {
    const hunk = ops.slice(range.from, range.to);
    out.push(hunkHeader(hunk));
    for (const op of hunk) {
      out.push(`${op.kind === "ctx" ? " " : op.kind === "del" ? "-" : "+"}${op.text}`);
    }
  }
  if (out.length > maxLines) {
    const kept = out.slice(0, maxLines - 1);
    kept.push(`… diff truncated (${out.length - maxLines + 1} more lines)`);
    return kept.join("\n");
  }
  return out.join("\n");
}
