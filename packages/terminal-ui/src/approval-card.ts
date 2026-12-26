/**
 * Inline approval card (spec §10.4 view B).
 *
 * Renders an `ApprovalRequest` and maps raw keys to approval intents. It does
 * NOT decide anything: policy already decided `ask`.
 */

import type { ApprovalRequest } from "@capsa/shared-types";
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { truncateToWidth, visibleWidth } from "./width.ts";

export type ApprovalIntent = "allow_once" | "allow_ttl" | "deny" | "deny_with_reason" | "view" | "unknown";

export interface ApprovalCardOptions {
  theme: ThemeTokens;
  noColor: boolean;
  maxDiffLines?: number;
  width?: number;
}

const DEFAULT_MAX_DIFF_LINES = 40;

/** Map a raw key to an approval intent: a/d/r/v/s. */
export function parseApprovalKey(key: string): ApprovalIntent {
  switch (key.toLowerCase()) {
    case "a":
      return "allow_once";
    case "s":
      return "allow_ttl";
    case "d":
      return "deny";
    case "r":
      return "deny_with_reason";
    case "v":
      return "view";
    default:
      return "unknown";
  }
}

/** Path-ish argument of a tool call, for the card header. */
function requestPath(req: ApprovalRequest): string {
  const args = req.args ?? {};
  for (const key of ["path", "file", "file_path", "target", "cwd", "command", "url"]) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return req.scopePattern;
}

interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
  oldNo?: number;
  newNo?: number;
}

/** Parse a unified diff, assigning line numbers per hunk. */
export function parseUnifiedDiff(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      out.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ kind: "add", text: line.slice(1), newNo });
      newNo += 1;
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", text: line.slice(1), oldNo });
      oldNo += 1;
    } else {
      const text = line.startsWith(" ") ? line.slice(1) : line;
      if (text.length === 0 && out.length === 0) continue;
      out.push({ kind: "ctx", text, oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
  }
  return out;
}

/** Render one diff line with a gutter and low-saturation +/- coloring. */
function renderDiffLine(line: DiffLine, theme: ThemeTokens, noColor: boolean, gutterWidth: number): string {
  if (line.kind === "hunk") {
    return paint(theme.fg.muted, line.text, noColor);
  }
  const num = line.kind === "add" ? line.newNo : line.oldNo;
  const gutter = String(num ?? "").padStart(gutterWidth, " ");
  if (line.kind === "add") {
    return `${paint(theme.fg.muted, gutter, noColor)} ${paint(theme.sem.ok, `+ ${line.text}`, noColor)}`;
  }
  if (line.kind === "del") {
    return `${paint(theme.fg.muted, gutter, noColor)} ${paint(theme.sem.danger, `- ${line.text}`, noColor)}`;
  }
  return `${paint(theme.fg.muted, gutter, noColor)} ${paint(theme.fg.secondary, `  ${line.text}`, noColor)}`;
}

/** Render the approval card as width-bounded lines. */
export function renderApprovalCard(req: ApprovalRequest, opts: ApprovalCardOptions): string[] {
  const { theme, noColor } = opts;
  const width = Math.max(20, opts.width ?? 100);
  const maxDiffLines = opts.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES;
  const guide = paint(theme.fg.muted, "│", noColor);
  const lines: string[] = [];

  // Header: ◆ Approval required · <tool> · <path> (agent)
  const header =
    paint(theme.sem.warn, "◆", noColor) +
    " " +
    paint(theme.fg.primary, "Approval required", noColor) +
    paint(theme.fg.muted, " · ", noColor) +
    paint(theme.accent.brand, req.toolName, noColor) +
    paint(theme.fg.muted, " · ", noColor) +
    paint(theme.fg.primary, requestPath(req), noColor) +
    paint(theme.fg.muted, ` (${req.agentId})`, noColor);
  lines.push(`${guide} ${header}`);

  // Policy reason.
  lines.push(`${guide} ${paint(theme.fg.secondary, `policy: ${req.policyReason}`, noColor)}`);

  // Diff.
  if (req.diff && req.diff.trim().length > 0) {
    const parsed = parseUnifiedDiff(req.diff);
    const collapsed = parsed.length > maxDiffLines;
    const shown = collapsed ? parsed.slice(0, maxDiffLines) : parsed;
    const gutterWidth = Math.max(
      2,
      ...shown.map((l) => String(l.oldNo ?? l.newNo ?? 0).length),
    );
    for (const line of shown) {
      lines.push(`${guide} ${renderDiffLine(line, theme, noColor, gutterWidth)}`);
    }
    if (collapsed) {
      lines.push(
        `${guide} ${paint(theme.accent.brand, `[v] View full diff (+${parsed.length - maxDiffLines} lines)`, noColor)}`,
      );
    }
  }

  // Scope on its own line so it never crowds out the action keys.
  lines.push(`${guide} ${paint(theme.fg.muted, `scope: ${req.scopePattern}`, noColor)}`);

  // Key hints.
  const hints: string[] = [
    paint(theme.fg.primary, "[a]", noColor) + paint(theme.fg.secondary, " Allow once", noColor),
  ];
  if (req.allowTtl) {
    hints.push(paint(theme.fg.primary, "[s]", noColor) + paint(theme.fg.secondary, " Allow 30m", noColor));
  }
  hints.push(paint(theme.fg.primary, "[d]", noColor) + paint(theme.fg.secondary, " Deny", noColor));
  hints.push(paint(theme.fg.primary, "[r]", noColor) + paint(theme.fg.secondary, " Deny + reason", noColor));
  hints.push(paint(theme.fg.primary, "[v]", noColor) + paint(theme.fg.secondary, " Full diff", noColor));
  lines.push(`${guide} ${hints.join("  ")}`);

  return lines.map((line) => truncateToWidth(line, width));
}

/** Max visible width across rendered card lines (test helper). */
export function approvalCardWidth(lines: readonly string[]): number {
  return lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
}
