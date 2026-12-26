/**
 * Context headroom bar (spec §6.1 bands, §10.4).
 *
 * Purely presentational: the band is derived from the used/window ratio so
 * the bar can render `headroom` RuntimeEvents without any policy logic.
 */

import { ansi256Fg, truecolorFg } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { visibleWidth } from "./width.ts";

export type HeadroomBand = "green" | "yellow" | "orange" | "red";

/** Compaction is suggested once context use crosses this percentage. */
export const nextCompactionThresholdPct = 70;

/** Non-overlapping bands in percent of the context window. */
export function headroomBand(used: number, window: number): HeadroomBand {
  const pct = window <= 0 ? 100 : (used / window) * 100;
  if (pct >= 85) return "red";
  if (pct >= 70) return "orange";
  if (pct >= 50) return "yellow";
  return "green";
}

export interface HeadroomOptions {
  width?: number;
  theme?: ThemeTokens;
  noColor?: boolean;
  /** Emit truecolor escapes instead of 256-color ones. */
  truecolor?: boolean;
  label?: string;
}

const FALLBACK_THEME: ThemeTokens = {
  fg: { primary: "#E6EDF3", secondary: "#8B949E", muted: "#484F58" },
  accent: { brand: "#4FB3A9", plan: "#A371F7" },
  sem: { ok: "#3FB950", warn: "#D29922", orange: "#DB6D28", danger: "#F85149" },
  surface: { subtle: "#161B22" },
};

function bandColor(band: HeadroomBand, theme: ThemeTokens): string {
  switch (band) {
    case "green":
      return theme.sem.ok;
    case "yellow":
      return theme.sem.warn;
    case "orange":
      return theme.sem.orange;
    case "red":
      return theme.sem.danger;
  }
}

/** `ctx ████░░░░░░ 38%` with `width` cells (default 10). */
export function renderHeadroomBar(used: number, window: number, opts: HeadroomOptions = {}): string {
  const theme = opts.theme ?? FALLBACK_THEME;
  const cells = Math.max(1, opts.width ?? 10);
  const pct = window <= 0 ? 100 : Math.min(100, Math.max(0, (used / window) * 100));
  const filled = Math.min(cells, Math.round((pct / 100) * cells));
  const band = headroomBand(used, window);
  const paint = (color: string, text: string): string => {
    if (opts.noColor) return text;
    return `${opts.truecolor ? truecolorFg(color) : ansi256Fg(color)}${text}\x1b[0m`;
  };
  const label = opts.label ?? "ctx";
  const full = paint(bandColor(band, theme), "█".repeat(filled));
  const empty = paint(theme.fg.muted, "░".repeat(cells - filled));
  const pctText = `${Math.round(pct)}%`;
  return `${label} ${full}${empty} ${pctText}`;
}

/** Height of a single-line bar in rows (helpers for layout code). */
export function headroomBarRows(): number {
  return 1;
}

/** Width the default bar occupies, for layout budgeting. */
export function headroomBarWidth(cells = 10): number {
  return visibleWidth(`ctx ${"█".repeat(cells)} 100%`);
}
