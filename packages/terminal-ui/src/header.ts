/**
 * Header (spec §10.4): `◤ capsa · my-backend (main)   Native Secure · anthropic · $0.14`
 * followed by a full-width thin `─` separator. No emoji.
 */

import type { SecurityBadge } from "@capsa/shared-types";
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { padToWidth, truncateToWidth, visibleWidth } from "./width.ts";

export interface HeaderState {
  project: string;
  branch: string;
  badge: SecurityBadge;
  provider?: string;
  costUsd: number;
  width: number;
}

export interface HeaderOptions {
  theme: ThemeTokens;
  noColor: boolean;
}

/** Badge color: `Limited` is visually distinct (warning), the others are ok. */
export function badgeColor(badge: SecurityBadge, theme: ThemeTokens): string {
  return badge === "Limited" ? theme.sem.warn : theme.sem.ok;
}

/** Render the header line plus separator. */
export function renderHeader(state: HeaderState, opts: HeaderOptions): string[] {
  const { theme, noColor } = opts;
  const width = Math.max(1, state.width);
  const left =
    paint(theme.accent.brand, "◤", noColor) +
    " " +
    paint(theme.fg.primary, `capsa · ${state.project}`, noColor) +
    " " +
    paint(theme.fg.secondary, `(${state.branch})`, noColor);

  const rightParts = [
    paint(badgeColor(state.badge, theme), state.badge, noColor),
    ...(state.provider ? [paint(theme.fg.secondary, state.provider, noColor)] : []),
    paint(theme.fg.secondary, `$${state.costUsd.toFixed(2)}`, noColor),
  ];
  const right = rightParts.join(paint(theme.fg.muted, " · ", noColor));

  const gap = width - visibleWidth(left) - visibleWidth(right);
  const line =
    gap >= 2
      ? `${left}${" ".repeat(gap)}${right}`
      : `${left} ${right}`;
  const separator = paint(theme.fg.muted, "─".repeat(width), noColor);
  return [padToWidth(truncateToWidth(line, width), width), separator];
}
