/**
 * Wide-screen sidebar (spec §10.4 view C, ≥120 cols).
 *
 * Right column separated by a single `│`, exactly `width` columns wide and
 * padded to `height` lines. Ledger entries carry the strict badges: an
 * observation is `[OBS · VERIFIED]`, an assertion is `[ASSERT · ACCEPTED]` -
 * the two never share a VERIFIED badge.
 */

import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { padToWidth, truncateToWidth, visibleWidth } from "./width.ts";

export interface SidebarBranch {
  branchId: string;
  kind: string;
  objective?: string;
  tokens: number;
  readSet: string[];
  elapsedSec: number;
  status: string;
}

export interface SidebarLedgerEntry {
  id: string;
  trustClass: "D" | "F";
  kind: string;
  text: string;
}

export interface SidebarTodo {
  content: string;
  status: "completed" | "in_progress" | "pending";
}

export interface SidebarState {
  branches: SidebarBranch[];
  slots: { used: number; total: number };
  spawnsLeft: number;
  ledger: SidebarLedgerEntry[];
  todos: SidebarTodo[];
  planMode: boolean;
}

export interface SidebarOptions {
  theme: ThemeTokens;
  noColor: boolean;
  width: number;
  height: number;
}

export function formatSidebarElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s.toString().padStart(2, "0")}s`;
}

export function formatSidebarTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function branchStatusColor(status: string, theme: ThemeTokens): string {
  const s = status.toLowerCase();
  if (s === "blocked" || s === "failed" || s === "error") return theme.sem.danger;
  if (s === "waiting" || s === "paused" || s === "awaiting_approval") return theme.sem.warn;
  if (s === "done" || s === "completed" || s === "accepted") return theme.sem.ok;
  return theme.accent.brand;
}

/** Badge for a ledger trust class: D = decision, F = fact (kind disambiguates). */
export function ledgerBadge(entry: SidebarLedgerEntry): string {
  if (entry.trustClass === "F") {
    return entry.kind === "observation" ? "[OBS · VERIFIED]" : "[ASSERT · ACCEPTED]";
  }
  return entry.kind === "constraint" ? "[CONSTRAINT]" : "[DECISION]";
}

/** Build the sidebar as exactly `width` columns × `height` lines. */
export function renderSidebar(state: SidebarState, opts: SidebarOptions): string[] {
  const { theme, noColor } = opts;
  const width = Math.max(4, opts.width);
  const height = Math.max(1, opts.height);
  const contentWidth = width - 2; // "│ " prefix

  const rows: string[] = [];
  const section = (title: string): void => {
    rows.push(paint(theme.fg.muted, title, noColor));
  };
  const item = (line: string): void => {
    rows.push("  " + line);
  };

  section(
    `BRANCHES ${state.slots.used}/${state.slots.total} · ${state.spawnsLeft} spawns left`,
  );
  if (state.branches.length === 0) {
    item(paint(theme.fg.muted, "no active branches", noColor));
  }
  for (const branch of state.branches) {
    const dot = paint(branchStatusColor(branch.status, theme), "●", noColor);
    const head = `${dot} ${paint(theme.fg.primary, branch.branchId, noColor)} ${paint(
      theme.fg.secondary,
      `${branch.kind} · ${formatSidebarTokens(branch.tokens)} tok · ${formatSidebarElapsed(branch.elapsedSec)}`,
      noColor,
    )}`;
    item(head);
    item(
      paint(
        theme.fg.muted,
        `${branch.objective ? `task ${branch.objective} · ` : ""}read_set ${branch.readSet.length > 0 ? branch.readSet.join(", ") : "-"} · status ${branch.status}`,
        noColor,
      ),
    );
  }

  rows.push("");
  section("LEDGER (/review)");
  if (state.ledger.length === 0) {
    item(paint(theme.fg.muted, "empty", noColor));
  }
  for (const entry of state.ledger) {
    const badge = ledgerBadge(entry);
    const badgeColor =
      entry.trustClass === "F"
        ? entry.kind === "observation"
          ? theme.sem.ok
          : theme.sem.warn
        : theme.accent.plan;
    item(
      `${paint(theme.fg.muted, entry.id, noColor)} ${paint(badgeColor, badge, noColor)} ${paint(
        theme.fg.secondary,
        entry.text,
        noColor,
      )}`,
    );
  }

  rows.push("");
  section(state.planMode ? "PLAN" : "TODO");
  if (state.todos.length === 0) {
    item(paint(theme.fg.muted, "no todos", noColor));
  }
  for (const todo of state.todos) {
    const marker =
      todo.status === "completed" ? "✓" : todo.status === "in_progress" ? "▸" : "○";
    const color =
      todo.status === "completed"
        ? theme.sem.ok
        : todo.status === "in_progress"
          ? theme.accent.brand
          : theme.fg.secondary;
    item(`${paint(color, marker, noColor)} ${paint(color, todo.content, noColor)}`);
  }

  const out: string[] = [];
  for (let y = 0; y < height; y += 1) {
    const raw = rows[y] ?? "";
    const content = padToWidth(truncateToWidth(raw, contentWidth), contentWidth);
    const line = `${paint(theme.fg.muted, "│", noColor)} ${content}`;
    out.push(padToWidth(line, width));
  }
  return out;
}

/** Minimum terminal width at which the sidebar is shown. */
export const SIDEBAR_MIN_WIDTH = 120;

/** Default sidebar width for a given terminal width. */
export function sidebarWidthFor(terminalWidth: number): number {
  return Math.min(46, Math.max(32, Math.round(terminalWidth * 0.32)));
}

/** True when the rendered sidebar is exactly `width` columns wide. */
export function sidebarFitsWidth(lines: readonly string[], width: number): boolean {
  return lines.every((line) => visibleWidth(line) === width);
}
