/**
 * Keyboard + command help overlay content (spec §10.5).
 *
 * `buildKeyHelpSections` turns the resolved keybindings into labelled,
 * grouped rows; `renderHelpOverlay` paints them as a scrollable, width-bounded
 * panel using the shared overlay heading and theme tokens.
 */
import { resolveKeybindings, formatKeyLabel, type Keybindings, type WorkbenchAction } from "./keybindings.ts";
import { renderOverlayHeading } from "./overlay.ts";
import { paint } from "./style.ts";
import type { ThemeTokens } from "./theme.ts";
import { truncateToWidth, visibleWidth } from "./width.ts";

export interface HelpSection {
  title: string;
  rows: { label: string; detail: string }[];
}

const ACTION_LABELS: Record<WorkbenchAction, string> = {
  toggle_mode: "Toggle PLAN/EXEC",
  toggle_fold: "Fold thinking/tools",
  steer: "Steer / dismiss",
  rewind: "Rewind",
  cancel: "Cancel",
  exit: "Exit",
  toggle_sidebar: "Sidebar",
  open_command_palette: "Command palette",
  cycle_thinking: "Cycle thinking",
  overlay_close: "Close overlay",
  newline: "New line",
  clear_screen: "Clear screen",
  shell_escape: "Shell escape",
  file_reference: "File reference",
  approval_allow: "Approval: allow",
  approval_ttl: "Approval: allow 30m",
  approval_deny: "Approval: deny",
  approval_reason: "Approval: deny + reason",
  approval_view: "Approval: full diff",
};

const GROUPS: { title: string; actions: readonly WorkbenchAction[] }[] = [
  {
    title: "Keys",
    actions: [
      "toggle_mode",
      "toggle_fold",
      "open_command_palette",
      "toggle_sidebar",
      "cycle_thinking",
      "clear_screen",
      "steer",
      "cancel",
      "exit",
      "rewind",
      "overlay_close",
      "newline",
      "shell_escape",
      "file_reference",
    ],
  },
  {
    title: "Approval",
    actions: ["approval_allow", "approval_ttl", "approval_deny", "approval_reason", "approval_view"],
  },
];

/** Grouped key help; disabled actions (empty key lists) are omitted. */
export function buildKeyHelpSections(keybindings?: Keybindings): HelpSection[] {
  const resolved = resolveKeybindings(keybindings);
  const sections: HelpSection[] = [];
  for (const group of GROUPS) {
    const rows: { label: string; detail: string }[] = [];
    for (const action of group.actions) {
      const keys = resolved[action];
      if (!keys || keys.length === 0) continue;
      rows.push({ label: ACTION_LABELS[action], detail: keys.map(formatKeyLabel).join(", ") });
    }
    if (rows.length > 0) sections.push({ title: group.title, rows });
  }
  return sections;
}

export interface HelpOverlayOptions {
  sections: HelpSection[];
  width: number;
  theme: ThemeTokens;
  noColor: boolean;
  scroll?: number;
  height?: number;
}

/** Paint the help sections into a scrollable, height-clamped list of lines. */
export function renderHelpOverlay(input: HelpOverlayOptions): string[] {
  const { theme, noColor } = input;
  const width = Math.max(1, input.width);
  const lines: string[] = [];
  const indent = "  ";
  for (const section of input.sections) {
    if (lines.length > 0) lines.push("");
    lines.push(renderOverlayHeading(section.title, { theme, noColor, width }));
    const keyWidth = Math.min(
      Math.max(0, ...section.rows.map((row) => visibleWidth(row.detail))),
      Math.max(0, width - visibleWidth(indent) * 2 - 8),
    );
    for (const row of section.rows) {
      const keys = row.detail + " ".repeat(Math.max(0, keyWidth - visibleWidth(row.detail)));
      const prefix = `${indent}${paint(theme.accent.brand, keys, noColor)}${indent}`;
      const label = paint(theme.fg.secondary, row.label, noColor);
      lines.push(truncateToWidth(`${prefix}${label}`, width));
    }
  }
  const scroll = Math.max(0, input.scroll ?? 0);
  const start = Math.min(scroll, Math.max(0, lines.length - 1));
  const view = lines.slice(start);
  const height = input.height === undefined ? view.length : Math.max(0, input.height);
  return view.slice(0, height).map((line) => truncateToWidth(line, width));
}
