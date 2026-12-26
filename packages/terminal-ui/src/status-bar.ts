/**
 * Status bar (spec §10.4).
 *
 * Left: mode capsule, model id, thinking level, headroom bar, cost.
 * Right: a contextual hint. Under 80 columns it collapses to
 * `[PLAN] sonnet 38%`.
 */

import { renderHeadroomBar } from "./headroom.ts";
import { formatKeyLabel } from "./keybindings.ts";
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { padToWidth, truncateToWidth, visibleWidth } from "./width.ts";

export interface StatusBarState {
  mode: "plan" | "exec";
  /** Approval mode shown next to the exec capsule: ask (default), plan or skip. */
  approvalMode?: "ask" | "plan" | "skip";
  modelId: string;
  thinking: "off" | "low" | "medium" | "high";
  usedTokens: number;
  windowTokens: number;
  costUsd: number;
  budgetUsd: number;
  /** Optional task token budget summary (when maxTokensPerTask is configured). */
  budgetTokens?: { used: number; limit: number; remaining: number };
  /** Optional compact Main agent state label. */
  mainState?: string;
  /** Optional live slot usage (e.g. 1/3). */
  slots?: { used: number; total: number };
  securityBadge: "Native Secure" | "External Isolated" | "Limited";
  width: number;
  sidebarOpen?: boolean;
  /** Key spec that toggles the sidebar (defaults to ctrl+b). */
  sidebarKey?: string;
}

export interface StatusBarOptions {
  theme: ThemeTokens;
  noColor: boolean;
}

export const COMPACT_WIDTH = 80;

function modeCapsule(mode: "plan" | "exec", theme: ThemeTokens, noColor: boolean): string {
  return mode === "plan"
    ? paint(theme.accent.plan, "[PLAN]", noColor)
    : paint(theme.accent.brand, "[EXEC]", noColor);
}

function thinkLabel(thinking: StatusBarState["thinking"]): string {
  switch (thinking) {
    case "off":
      return "off";
    case "low":
      return "low";
    case "medium":
      return "med";
    case "high":
      return "high";
  }
}

function pctOf(state: StatusBarState): number {
  return state.windowTokens <= 0
    ? 100
    : Math.min(100, Math.max(0, Math.round((state.usedTokens / state.windowTokens) * 100)));
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** Render the status bar as exactly `width` columns. */
export function renderStatusBar(state: StatusBarState, opts: StatusBarOptions): string {
  const { theme, noColor } = opts;
  const width = Math.max(1, state.width);
  // Skip mode is a deliberate risk state: keep it visible in the capsule.
  const capsule =
    state.approvalMode === "skip" && state.mode === "exec"
      ? paint(theme.sem.warn, "[EXEC:SKIP]", noColor)
      : modeCapsule(state.mode, theme, noColor);

  if (width < COMPACT_WIDTH) {
    const compact = `${capsule} ${paint(theme.fg.secondary, state.modelId, noColor)} ${paint(
      theme.fg.primary,
      `${pctOf(state)}%`,
      noColor,
    )}`;
    return padToWidth(truncateToWidth(compact, width), width);
  }

  const headroom = renderHeadroomBar(state.usedTokens, state.windowTokens, {
    theme,
    noColor,
  });
  const fmtTok = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const budgetText = state.budgetTokens
    ? `tok:${fmtTok(state.budgetTokens.used)}/${fmtTok(state.budgetTokens.limit)}`
    : `${fmtUsd(state.costUsd)}/${fmtUsd(state.budgetUsd)}`;
  const leftParts = [
    capsule,
    paint(theme.fg.primary, state.modelId, noColor),
    paint(theme.fg.secondary, `think:${thinkLabel(state.thinking)}`, noColor),
    ...(state.mainState ? [paint(theme.fg.secondary, `main:${state.mainState}`, noColor)] : []),
    ...(state.slots ? [paint(theme.fg.secondary, `slots:${state.slots.used}/${state.slots.total}`, noColor)] : []),
    headroom,
    paint(theme.fg.secondary, budgetText, noColor),
  ];
  const left = leftParts.join(" ");

  const sidebarKey = state.sidebarKey === undefined ? "ctrl+b" : state.sidebarKey;
  const sidebarKeyLabel = sidebarKey ? formatKeyLabel(sidebarKey) : "";
  const hint =
    state.sidebarOpen === undefined || sidebarKey === ""
      ? ""
      : paint(theme.fg.muted, state.sidebarOpen ? `${sidebarKeyLabel} hide sidebar` : `${sidebarKeyLabel} show sidebar`, noColor);

  if (hint.length === 0) return padToWidth(truncateToWidth(left, width), width);
  const gap = width - visibleWidth(left) - visibleWidth(hint);
  if (gap < 1) return padToWidth(truncateToWidth(left, width), width);
  return padToWidth(`${left}${" ".repeat(gap)}${hint}`, width);
}
