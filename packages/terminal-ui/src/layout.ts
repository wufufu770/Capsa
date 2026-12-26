/**
 * Responsive layout (spec §10.5): compact < 80, default 80–119, wide ≥ 120.
 *
 * The sidebar only appears in wide mode when it is open. Blocks are joined
 * with one blank line and no line ever exceeds the requested width.
 */

import { padToWidth, truncateToWidth, visibleWidth } from "./width.ts";

export type LayoutMode = "compact" | "default" | "wide";

export const COMPACT_MAX = 80;
export const WIDE_MIN = 120;

export function layoutMode(width: number): LayoutMode {
  if (width < COMPACT_MAX) return "compact";
  if (width < WIDE_MIN) return "default";
  return "wide";
}

export interface ComposeMainScreenOptions {
  width: number;
  height: number;
  header: string | string[];
  stream: string[];
  statusBar: string;
  input: string | string[];
  sidebar?: string[];
  sidebarOpen: boolean;
}

/** Compose the main screen as exactly `width` columns, at most `height` rows. */
export function composeMainScreen(opts: ComposeMainScreenOptions): string[] {
  const width = Math.max(1, opts.width);
  const height = Math.max(1, opts.height);
  const mode = layoutMode(width);
  const showSidebar = mode === "wide" && opts.sidebarOpen && opts.sidebar !== undefined && opts.sidebar.length > 0;

  const sidebarLines = showSidebar ? opts.sidebar! : [];
  const sidebarWidth = showSidebar ? visibleWidth(sidebarLines[0] ?? "") : 0;
  const mainWidth = showSidebar ? Math.max(1, width - sidebarWidth - 1) : width; // 1 for │

  const toLines = (v: string | string[]): string[] => (Array.isArray(v) ? v : v.split("\n"));
  const header = toLines(opts.header);
  const input = toLines(opts.input);

  const fixedRows = header.length + 1 + input.length + 1 + 1; // header, blank, input, blank, status
  const streamBudget = Math.max(0, height - fixedRows);
  const stream = opts.stream.slice(Math.max(0, opts.stream.length - streamBudget));

  const body: string[] = [...header, "", ...stream, "", ...input, "", opts.statusBar];

  const out: string[] = [];
  for (let y = 0; y < Math.min(height, body.length); y += 1) {
    const mainLine = padToWidth(truncateToWidth(body[y] ?? "", mainWidth), mainWidth);
    if (showSidebar) {
      const side = padToWidth(truncateToWidth(sidebarLines[y] ?? "", sidebarWidth), sidebarWidth);
      out.push(padToWidth(`${mainLine}│${side}`, width));
    } else {
      out.push(padToWidth(mainLine, width));
    }
  }
  return out;
}
