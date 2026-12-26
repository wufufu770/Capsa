/**
 * Overlay widgets (spec §10.4 view D): command palette, inline suggestions
 * and the activity line. Width-bounded, no double frames, low-saturation.
 */
import { formatDuration } from "./message-stream.ts";
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { truncateToWidth, visibleWidth } from "./width.ts";

export interface PaletteItem {
  label: string;
  description?: string;
  hint?: string;
}

export interface PaletteOptions {
  theme: ThemeTokens;
  noColor: boolean;
  width: number;
  maxRows?: number;
}

export interface PaletteState {
  title: string;
  query?: string;
  items: readonly PaletteItem[];
  selectedIndex: number;
}

/** Render the command palette as a bordered-on-the-left panel with a query line. */
export function renderPalette(state: PaletteState, opts: PaletteOptions): string[] {
  const { theme, noColor } = opts;
  const width = Math.max(20, opts.width);
  const maxRows = Math.max(1, opts.maxRows ?? 10);
  const lines: string[] = [];
  const guide = paint(theme.fg.muted, "│", noColor);
  const title = `── ${state.title}${state.query ? ` · ${state.query}` : ""} `;
  const rule = "─".repeat(Math.max(0, width - visibleWidth(title)));
  lines.push(truncateToWidth(paint(theme.accent.brand, title, noColor) + paint(theme.fg.muted, rule, noColor), width));

  if (state.items.length === 0) {
    lines.push(`${guide} ${paint(theme.fg.muted, "no matches", noColor)}`);
  }
  const start = Math.max(0, Math.min(state.selectedIndex - Math.floor(maxRows / 2), Math.max(0, state.items.length - maxRows)));
  const slice = state.items.slice(start, start + maxRows);
  slice.forEach((item, offset) => {
    const index = start + offset;
    const selected = index === state.selectedIndex;
    const marker = selected ? paint(theme.accent.brand, "▸", noColor) : " ";
    const label = selected ? paint(theme.accent.brand, item.label, noColor) : paint(theme.fg.primary, item.label, noColor);
    const desc = item.description ? paint(theme.fg.secondary, `  ${item.description}`, noColor) : "";
    const hint = item.hint ? paint(theme.fg.muted, `  ${item.hint}`, noColor) : "";
    lines.push(truncateToWidth(`${guide} ${marker} ${label}${desc}${hint}`, width));
  });
  if (state.items.length > maxRows) {
    const shownEnd = Math.min(state.items.length, start + maxRows);
    lines.push(`${guide} ${paint(theme.fg.muted, `${start + 1}-${shownEnd} of ${state.items.length}`, noColor)}`);
  }
  lines.push(
    `${guide} ${paint(theme.fg.muted, "↑↓ move · Enter select · Esc close", noColor)}`,
  );
  return lines.map((line) => truncateToWidth(line, width));
}

export interface SuggestionItem {
  label: string;
  description?: string;
}

/** Compact inline completion list shown above the input line. */
export function renderSuggestions(items: readonly SuggestionItem[], selectedIndex: number, opts: PaletteOptions): string[] {
  const { theme, noColor } = opts;
  const width = Math.max(20, opts.width);
  const maxRows = Math.max(1, opts.maxRows ?? 6);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(maxRows / 2), Math.max(0, items.length - maxRows)));
  const slice = items.slice(start, start + maxRows);
  return slice.map((item, offset) => {
    const selected = start + offset === selectedIndex;
    const marker = selected ? paint(theme.accent.brand, "▸", noColor) : " ";
    const label = selected ? paint(theme.accent.brand, item.label, noColor) : paint(theme.fg.secondary, item.label, noColor);
    const desc = item.description ? paint(theme.fg.muted, `  ${item.description}`, noColor) : "";
    return truncateToWidth(` ${marker} ${label}${desc}`, width);
  });
}

/** `● Running run_command… · 1.2s` activity line shown while a turn is busy. */
export function renderActivity(label: string, elapsedMs: number, opts: { theme: ThemeTokens; noColor: boolean }): string {
  const { theme, noColor } = opts;
  const dots = ".".repeat(1 + (Math.max(0, Math.floor(elapsedMs / 400)) % 3));
  return `${paint(theme.accent.brand, "●", noColor)} ${paint(theme.fg.secondary, `${label}${dots}`, noColor)} ${paint(theme.fg.muted, `· ${formatDuration(elapsedMs)}`, noColor)}`;
}

/** `── /help ─────` section heading used by overlays. */
export function renderOverlayHeading(title: string, opts: { theme: ThemeTokens; noColor: boolean; width: number }): string {
  const prefix = `── ${title} `;
  const rest = Math.max(0, opts.width - visibleWidth(prefix));
  return truncateToWidth(
    paint(opts.theme.accent.brand, prefix, opts.noColor) + paint(opts.theme.fg.muted, "─".repeat(rest), opts.noColor),
    opts.width,
  );
}
