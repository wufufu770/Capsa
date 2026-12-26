import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

/**
 * User UI configuration (`~/.config/capsa/ui.yaml`, `keybindings.yaml`).
 *
 * Purely presentational: theme name, sidebar defaults, diff folding and key
 * bindings. It never widens policy or security boundaries.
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
  "clear_screen",
  "newline",
  "shell_escape",
  "file_reference",
  "approval_allow",
  "approval_ttl",
  "approval_deny",
  "approval_reason",
  "approval_view",
] as const;

export type WorkbenchAction = (typeof WORKBENCH_ACTIONS)[number];

export type KeybindingMap = Partial<Record<WorkbenchAction, string[]>>;

export interface UiConfig {
  /** "auto" | "dark" | "light" | custom theme name from `themes/`. */
  theme: string;
  sidebarOpen: boolean;
  sidebarAuto: boolean;
  maxDiffLines: number;
  showTimestamps: boolean;
  keybindings: KeybindingMap;
}

export interface UiConfigLoadResult {
  config: UiConfig;
  warnings: string[];
}

export const DEFAULT_UI_CONFIG: UiConfig = {
  theme: "auto",
  sidebarOpen: false,
  sidebarAuto: false,
  maxDiffLines: 40,
  showTimestamps: false,
  keybindings: {},
};

const NAMED_KEY = "(?:escape|esc|enter|return|tab|space|backspace|delete|insert|clear|home|end|pageup|pagedown|up|down|left|right|f(?:1[0-2]|[1-9]))";
const KEY_SPEC_RE = new RegExp(
  `^(?:(?:ctrl|shift|alt|super)\\+)*(?:${NAMED_KEY}|[a-z0-9]|[!@#$%^&*()_+\\-=\\[\\]{};:'",.<>\\/?\`~\\\\])$`,
  "i",
);

function normalizeKeyList(value: unknown, action: string, warnings: string[]): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : null;
  if (!raw) {
    warnings.push(`keybindings: '${action}' must be a key string or list of keys`);
    return undefined;
  }
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const spec = item.trim().toLowerCase();
    if (!spec) continue;
    if (!KEY_SPEC_RE.test(spec)) {
      warnings.push(`keybindings: invalid key '${item}' for '${action}'`);
      continue;
    }
    if (!keys.includes(spec)) keys.push(spec);
  }
  return keys.length > 0 ? keys : undefined;
}

/** Parse a keybinding mapping object; unknown actions are ignored with a warning. */
export function parseKeybindings(raw: unknown, warnings: string[] = []): KeybindingMap {
  const out: KeybindingMap = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [action, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(WORKBENCH_ACTIONS as readonly string[]).includes(action)) {
      warnings.push(`keybindings: unknown action '${action}'`);
      continue;
    }
    const keys = normalizeKeyList(value, action, warnings);
    if (keys) out[action as WorkbenchAction] = keys;
  }
  return out;
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function asPositiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

export function loadUiConfig(configDir: string): UiConfigLoadResult {
  const warnings: string[] = [];
  const config: UiConfig = { ...DEFAULT_UI_CONFIG, keybindings: {} };
  const uiFile = join(configDir, "ui.yaml");
  if (existsSync(uiFile)) {
    try {
      const parsed = parseYaml(readFileSync(uiFile, "utf8")) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.theme === "string" && parsed.theme.trim()) config.theme = parsed.theme.trim();
        const sidebar = parsed.sidebar;
        if (typeof sidebar === "object" && sidebar !== null) {
          const s = sidebar as Record<string, unknown>;
          const open = asBoolean(s.open);
          const auto = asBoolean(s.auto);
          if (open !== undefined) config.sidebarOpen = open;
          if (auto !== undefined) config.sidebarAuto = auto;
        }
        const diff = parsed.diff;
        if (typeof diff === "object" && diff !== null) {
          const max = asPositiveInt((diff as Record<string, unknown>).max_lines);
          if (max !== undefined) config.maxDiffLines = max;
        }
        const ts = asBoolean(parsed.show_timestamps);
        if (ts !== undefined) config.showTimestamps = ts;
        if (parsed.keybindings !== undefined) {
          Object.assign(config.keybindings, parseKeybindings(parsed.keybindings, warnings));
        }
      }
    } catch (err) {
      warnings.push(`ui.yaml: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const kbFile = join(configDir, "keybindings.yaml");
  if (existsSync(kbFile)) {
    try {
      const parsed = parseYaml(readFileSync(kbFile, "utf8"));
      Object.assign(config.keybindings, parseKeybindings(parsed, warnings));
    } catch (err) {
      warnings.push(`keybindings.yaml: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { config, warnings };
}

/** Persist a partial UI configuration update (merge with the current file). */
export function saveUiConfig(configDir: string, patch: Partial<Omit<UiConfig, "keybindings">>): void {
  const uiFile = join(configDir, "ui.yaml");
  let current: Record<string, unknown> = {};
  if (existsSync(uiFile)) {
    try {
      const parsed = parseYaml(readFileSync(uiFile, "utf8")) as Record<string, unknown> | null;
      if (parsed && typeof parsed === "object") current = parsed;
    } catch {
      // A corrupt file is replaced by the explicit patch, not silently kept.
    }
  }
  const next: Record<string, unknown> = { ...current };
  if (patch.theme !== undefined) next.theme = patch.theme;
  if (patch.showTimestamps !== undefined) next.show_timestamps = patch.showTimestamps;
  if (patch.sidebarOpen !== undefined || patch.sidebarAuto !== undefined) {
    const sidebar = typeof next.sidebar === "object" && next.sidebar !== null ? (next.sidebar as Record<string, unknown>) : {};
    if (patch.sidebarOpen !== undefined) sidebar.open = patch.sidebarOpen;
    if (patch.sidebarAuto !== undefined) sidebar.auto = patch.sidebarAuto;
    next.sidebar = sidebar;
  }
  if (patch.maxDiffLines !== undefined) {
    const diff = typeof next.diff === "object" && next.diff !== null ? (next.diff as Record<string, unknown>) : {};
    diff.max_lines = patch.maxDiffLines;
    next.diff = diff;
  }
  mkdirSync(configDir, { recursive: true });
  writeFileSync(uiFile, stringifyYaml(next), { encoding: "utf8", mode: 0o600 });
}

/** List custom theme names found in `themes/` (without extension). */
export function listThemeNames(themesDir: string): string[] {
  if (!existsSync(themesDir)) return [];
  try {
    return readdirSync(themesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(ya?ml|json)$/i.test(e.name))
      .map((e) => e.name.replace(/\.(ya?ml|json)$/i, ""))
      .sort();
  } catch {
    return [];
  }
}

/** Read the user's append-system prompt (`APPEND_SYSTEM.md` / `SYSTEM.md`), user dir only. */
export function loadSystemPromptExtras(configDir: string): { append?: string; system?: string; warnings: string[] } {
  const warnings: string[] = [];
  const read = (name: string): string | undefined => {
    const file = join(configDir, name);
    if (!existsSync(file)) return undefined;
    try {
      const text = readFileSync(file, "utf8").trim();
      return text.length > 0 ? text : undefined;
    } catch (err) {
      warnings.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
  const append = read("APPEND_SYSTEM.md");
  const system = read("SYSTEM.md");
  return { ...(append ? { append } : {}), ...(system ? { system } : {}), warnings };
}
