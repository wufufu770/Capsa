/**
 * Message / capsule rendering (spec §10.3).
 *
 * Thinking capsules, tool capsules, L3 labels and todo progress. Purely
 * presentational: every capsule is built from already-decided runtime state.
 */

import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { truncateToWidth } from "./width.ts";

export interface StreamOptions {
  theme: ThemeTokens;
  noColor: boolean;
  width?: number;
}

export interface ThinkingCapsule {
  durationMs: number;
  tokens: number;
  expanded: boolean;
  text: string;
}

export interface ToolCapsule {
  toolName: string;
  summary: string;
  ok: boolean;
  durationMs: number;
  expanded: boolean;
  outputPreview?: string;
}

/** `12400 -> "12.4k"`, `999 -> "999"`, `1200000 -> "1.2M"`. */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1000) {
    const v = n / 1000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(n);
}

/** `3200 -> "3.2s"`, `14 -> "14ms"`, `90000 -> "1m30s"`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s.toString().padStart(2, "0")}s`;
}

/** Collapsed: one muted line; expanded: an indented thin-bar grey block. */
export function renderThinkingCapsule(c: ThinkingCapsule, opts: StreamOptions): string[] {
  const { theme, noColor } = opts;
  const meta = `${formatDuration(c.durationMs)} · ${formatTokens(c.tokens)} tok`;
  if (!c.expanded) {
    return [paint(theme.fg.muted, `▸ Thought for ${meta}`, noColor)];
  }
  const lines = [paint(theme.fg.muted, `▾ Thought for ${meta}`, noColor)];
  for (const line of c.text.split("\n")) {
    lines.push(paint(theme.fg.muted, `│ ${line}`, noColor));
  }
  return opts.width ? lines.map((l) => truncateToWidth(l, opts.width!)) : lines;
}

/** Max auto-expanded error lines for a failed capsule. */
const MAX_ERROR_LINES = 4;

/** `✓ read src/db/pool.ts:40-92 (14ms)` or a danger capsule for failures. */
export function renderToolCapsule(c: ToolCapsule, opts: StreamOptions): string[] {
  const { theme, noColor } = opts;
  const marker = c.ok ? paint(theme.sem.ok, "✓", noColor) : paint(theme.sem.danger, "✗", noColor);
  const name = paint(c.ok ? theme.fg.primary : theme.sem.danger, c.toolName, noColor);
  const summary = paint(c.ok ? theme.fg.secondary : theme.sem.danger, c.summary, noColor);
  const duration = paint(theme.fg.muted, `(${formatDuration(c.durationMs)})`, noColor);
  const lines = [`${marker} ${name} ${summary} ${duration}`];

  const shouldShowOutput = !c.ok || c.expanded;
  if (shouldShowOutput && c.outputPreview && c.outputPreview.trim().length > 0) {
    const previewLines = c.outputPreview.split("\n");
    const shown = c.ok ? previewLines : previewLines.slice(0, MAX_ERROR_LINES);
    for (const line of shown) {
      lines.push(paint(c.ok ? theme.fg.secondary : theme.sem.danger, `  ${line}`, noColor));
    }
    if (!c.ok && previewLines.length > shown.length) {
      lines.push(paint(theme.fg.muted, `  … ${previewLines.length - shown.length} more lines`, noColor));
    }
  }
  return opts.width ? lines.map((l) => truncateToWidth(l, opts.width!)) : lines;
}

export interface ToolCapsuleGroup {
  kind: "single" | "read_group";
  capsules: ToolCapsule[];
}

const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "find",
  "search",
  "cat",
  "head",
  "tail",
  "read_file",
  "list_dir",
  "search_text",
  "artifact_read",
]);

/** Group consecutive successful read-only capsules into one block. */
export function groupConsecutiveReadTools(capsules: readonly ToolCapsule[]): ToolCapsuleGroup[] {
  const groups: ToolCapsuleGroup[] = [];
  let run: ToolCapsule[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    groups.push(run.length > 1 ? { kind: "read_group", capsules: run } : { kind: "single", capsules: run });
    run = [];
  };
  for (const capsule of capsules) {
    if (capsule.ok && READ_ONLY_TOOLS.has(capsule.toolName)) {
      run.push(capsule);
    } else {
      flush();
      groups.push({ kind: "single", capsules: [capsule] });
    }
  }
  flush();
  return groups;
}

/** Render a grouped read block as a single summary line. */
export function renderReadGroup(group: ToolCapsuleGroup, opts: StreamOptions): string[] {
  if (group.kind === "single") {
    const [capsule] = group.capsules;
    return capsule ? renderToolCapsule(capsule, opts) : [];
  }
  const { theme, noColor } = opts;
  const totalMs = group.capsules.reduce((sum, c) => sum + c.durationMs, 0);
  const first = group.capsules[0]!.summary;
  const line = `${paint(theme.sem.ok, "✓", noColor)} ${paint(theme.fg.primary, "read", noColor)} ${paint(
    theme.fg.secondary,
    `×${group.capsules.length} ${first}`,
    noColor,
  )} ${paint(theme.fg.muted, `(${formatDuration(totalMs)})`, noColor)}`;
  return [opts.width ? truncateToWidth(line, opts.width) : line];
}

export interface L3Label {
  kind: string;
  lines: number;
  artifactId: string;
}

/** `[L3 paste · 84 lines · art_01J]` */
export function renderL3Label(label: L3Label, opts?: { theme?: ThemeTokens; noColor?: boolean }): string {
  const text = `[L3 ${label.kind} · ${label.lines} lines · ${label.artifactId}]`;
  if (!opts?.theme || opts.noColor) return text;
  return paint(opts.theme.fg.muted, text, false);
}

export interface TodoItemLike {
  content: string;
  status: "completed" | "in_progress" | "pending";
}

/** `▸ 2/4 检查连接池回收逻辑` - progress plus the current in-progress item. */
export function renderTodoProgress(
  todos: readonly TodoItemLike[],
  opts?: { theme?: ThemeTokens; noColor?: boolean },
): string {
  const done = todos.filter((t) => t.status === "completed").length;
  const current = todos.find((t) => t.status === "in_progress");
  const text = `▸ ${done}/${todos.length}${current ? ` ${current.content}` : ""}`;
  if (!opts?.theme || opts.noColor) return text;
  return paint(opts.theme.accent.brand, text, false);
}
