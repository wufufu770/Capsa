/**
 * Workbench keybindings (spec §10.5) with user overrides.
 *
 * Key specs use pi-tui's `matchesKey` vocabulary (`ctrl+b`, `shift+tab`,
 * `escape`, `enter`, `up`, ...). This module is pure data; the pi-tui import
 * stays confined to `engine/adapter.ts`.
 */
export const WORKBENCH_ACTIONS = [
  "toggle_mode",
  "toggle_fold",
  "steer",
  "rewind",
  "cancel",
  "exit",
  "toggle_sidebar",
  "open_command_palette",
  "cycle_thinking",
  "overlay_close",
  "newline",
  "clear_screen",
  "shell_escape",
  "file_reference",
  "approval_allow",
  "approval_ttl",
  "approval_deny",
  "approval_reason",
  "approval_view",
] as const;

export type WorkbenchAction = (typeof WORKBENCH_ACTIONS)[number];

export type Keybindings = Partial<Record<WorkbenchAction, string[]>>;

export const DEFAULT_KEYBINDINGS: Record<WorkbenchAction, string[]> = {
  toggle_mode: ["shift+tab"],
  toggle_fold: ["ctrl+o"],
  steer: ["escape"],
  rewind: [],
  cancel: ["ctrl+c"],
  exit: ["ctrl+d"],
  toggle_sidebar: ["ctrl+b"],
  open_command_palette: ["ctrl+k"],
  cycle_thinking: ["ctrl+t"],
  overlay_close: ["escape"],
  newline: ["shift+enter", "ctrl+j"],
  clear_screen: ["ctrl+l"],
  shell_escape: ["!"],
  file_reference: ["@"],
  approval_allow: ["a"],
  approval_ttl: ["s"],
  approval_deny: ["d"],
  approval_reason: ["r"],
  approval_view: ["v"],
};

/** Merge user overrides onto defaults; an explicit empty list disables an action. */
export function resolveKeybindings(overrides?: Keybindings): Record<WorkbenchAction, string[]> {
  const out: Record<WorkbenchAction, string[]> = { ...DEFAULT_KEYBINDINGS };
  if (!overrides) return out;
  for (const action of WORKBENCH_ACTIONS) {
    const value = overrides[action];
    if (Array.isArray(value)) out[action] = [...value];
  }
  return out;
}

const KEY_LABELS: Record<string, string> = {
  "shift+tab": "Shift+Tab",
  "ctrl+o": "Ctrl+O",
  "ctrl+b": "Ctrl+B",
  "ctrl+k": "Ctrl+K",
  "ctrl+t": "Ctrl+T",
  "ctrl+c": "Ctrl+C",
  "ctrl+j": "Ctrl+J",
  "shift+enter": "Shift+Enter",
  escape: "Esc",
  esc: "Esc",
  enter: "Enter",
  up: "Up",
  down: "Down",
  tab: "Tab",
};

export function formatKeyLabel(spec: string): string {
  const lower = spec.toLowerCase();
  if (KEY_LABELS[lower]) return KEY_LABELS[lower]!;
  return lower
    .split("+")
    .map((part) => (part.length === 1 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("+");
}

/** Compact footer hint built from the active bindings. */
export function formatKeybindingsHint(kb: Record<WorkbenchAction, string[]> = DEFAULT_KEYBINDINGS): string {
  const first = (action: WorkbenchAction): string | undefined => kb[action]?.[0];
  const parts: string[] = [];
  const add = (action: WorkbenchAction, label: string): void => {
    const key = first(action);
    if (key) parts.push(`${formatKeyLabel(key)} ${label}`);
  };
  add("toggle_mode", "mode");
  add("toggle_fold", "fold");
  add("open_command_palette", "commands");
  add("toggle_sidebar", "sidebar");
  add("steer", "steer");
  return parts.join(" · ");
}
