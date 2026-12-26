/**
 * Built-in named theme presets beyond dark/light (spec §10.2).
 *
 * Each preset pairs a base (`dark` | `light`) with hex overrides that are merged
 * onto the matching base palette via `applyPaletteOverrides`. Names never
 * collide with the `auto` / `dark` / `light` selectors handled by
 * `resolveTheme`, so callers can resolve a preset and pass its palette through
 * `resolveTheme({ palette, configTheme: base })`.
 */
import {
  DARK_PALETTE,
  LIGHT_PALETTE,
  applyPaletteOverrides,
  type ThemePalette,
  type ThemePaletteOverrides,
} from "./theme.ts";

export interface BuiltinTheme {
  name: string;
  label: string;
  base: "dark" | "light";
  overrides: ThemePaletteOverrides;
}

export const BUILTIN_THEMES: readonly BuiltinTheme[] = [
  {
    name: "tokyo-night",
    label: "Tokyo Night",
    base: "dark",
    overrides: {
      fg: { primary: "#c0caf5", secondary: "#9aa5ce", muted: "#565f89" },
      accent: { brand: "#7aa2f7", plan: "#bb9af7" },
      sem: { ok: "#9ece6a", warn: "#e0af68", orange: "#ff9e64", danger: "#f7768e" },
      surface: { subtle: "#1a1b26" },
    },
  },
  {
    name: "catppuccin-mocha",
    label: "Catppuccin Mocha",
    base: "dark",
    overrides: {
      fg: { primary: "#cdd6f4", secondary: "#a6adc8", muted: "#6c7086" },
      accent: { brand: "#89b4fa", plan: "#cba6f7" },
      sem: { ok: "#a6e3a1", warn: "#f9e2af", orange: "#fab387", danger: "#f38ba8" },
      surface: { subtle: "#1e1e2e" },
    },
  },
  {
    name: "gruvbox-dark",
    label: "Gruvbox Dark",
    base: "dark",
    overrides: {
      fg: { primary: "#ebdbb2", secondary: "#a89984", muted: "#665c54" },
      accent: { brand: "#83a598", plan: "#d3869b" },
      sem: { ok: "#b8bb26", warn: "#fabd2f", orange: "#fe8019", danger: "#fb4934" },
      surface: { subtle: "#282828" },
    },
  },
  {
    name: "nord",
    label: "Nord",
    base: "dark",
    overrides: {
      fg: { primary: "#eceff4", secondary: "#d8dee9", muted: "#4c566a" },
      accent: { brand: "#88c0d0", plan: "#b48ead" },
      sem: { ok: "#a3be8c", warn: "#ebcb8b", orange: "#d08770", danger: "#bf616a" },
      surface: { subtle: "#2e3440" },
    },
  },
  {
    name: "solarized-light",
    label: "Solarized Light",
    base: "light",
    overrides: {
      fg: { primary: "#073642", secondary: "#586e75", muted: "#93a1a1" },
      accent: { brand: "#268bd2", plan: "#6c71c4" },
      sem: { ok: "#859900", warn: "#b58900", orange: "#cb4b16", danger: "#dc322f" },
      surface: { subtle: "#fdf6e3" },
    },
  },
  {
    name: "github-light",
    label: "GitHub Light",
    base: "light",
    overrides: {
      fg: { primary: "#1f2328", secondary: "#57606a", muted: "#8c959f" },
      accent: { brand: "#0969da", plan: "#8250df" },
      sem: { ok: "#1a7f37", warn: "#9a6700", orange: "#bc4c00", danger: "#cf222e" },
      surface: { subtle: "#f6f8fa" },
    },
  },
  {
    name: "high-contrast",
    label: "High Contrast",
    base: "dark",
    overrides: {
      fg: { primary: "#ffffff", secondary: "#e0e0e0", muted: "#9a9a9a" },
      accent: { brand: "#5ac8fa", plan: "#c792ea" },
      sem: { ok: "#7ee787", warn: "#ffd866", orange: "#ffa657", danger: "#ff6b6b" },
      surface: { subtle: "#000000" },
    },
  },
];

/** Look up a built-in preset by name (case-insensitive, surrounding space ignored). */
export function findBuiltinTheme(name: string): BuiltinTheme | undefined {
  const wanted = name.trim().toLowerCase();
  return BUILTIN_THEMES.find((theme) => theme.name === wanted);
}

/** Names of every built-in preset, in declaration order. */
export function builtinThemeNames(): string[] {
  return BUILTIN_THEMES.map((theme) => theme.name);
}

/** Resolve a preset to a concrete palette + base, or null when unknown. */
export function resolveBuiltinTheme(name: string): { palette: ThemePalette; base: "dark" | "light" } | null {
  const theme = findBuiltinTheme(name);
  if (!theme) return null;
  const base = theme.base === "light" ? LIGHT_PALETTE : DARK_PALETTE;
  return { palette: applyPaletteOverrides(base, theme.overrides), base: theme.base };
}
