/**
 * Design tokens (spec §10.2).
 *
 * Dark and Light palettes with hex values and 256-color indices, plus an
 * `ansi()` helper that degrades to plain text under NO_COLOR.
 */
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

export interface ThemeTokens {
  fg: { primary: string; secondary: string; muted: string };
  accent: { brand: string; plan: string };
  sem: { ok: string; warn: string; orange: string; danger: string };
  surface: { subtle: string };
}

/** A token color: hex for truecolor, 256-color index for indexed output. */
export interface TokenColor {
  hex: string;
  ansi256: number;
}

export interface ThemePalette {
  fg: { primary: TokenColor; secondary: TokenColor; muted: TokenColor };
  accent: { brand: TokenColor; plan: TokenColor };
  sem: { ok: TokenColor; warn: TokenColor; orange: TokenColor; danger: TokenColor };
  surface: { subtle: TokenColor };
}

export type ThemeMode = "dark" | "light" | "none";

export interface ResolvedTheme {
  mode: ThemeMode;
  tokens: ThemeTokens;
  palette: ThemePalette;
  ansi(color: string, text: string): string;
}

/** Hex overrides for any token, loaded from `ui.yaml` or `themes/<name>.yaml|json`. */
export interface ThemePaletteOverrides {
  fg?: Partial<Record<"primary" | "secondary" | "muted", string>>;
  accent?: Partial<Record<"brand" | "plan", string>>;
  sem?: Partial<Record<"ok" | "warn" | "orange" | "danger", string>>;
  surface?: Partial<Record<"subtle", string>>;
}

export interface ResolveThemeOptions {
  env?: NodeJS.ProcessEnv;
  terminalBackground?: "dark" | "light";
  /** "auto" | "dark" | "light" or a custom theme name resolved by the caller via `palette`. */
  configTheme?: string;
  /** Explicit base palette (e.g. a custom theme loaded from `themes/`). */
  palette?: ThemePalette;
  /** Hex overrides merged onto the base palette. */
  overrides?: ThemePaletteOverrides;
}

const tok = (hex: string, ansi256: number): TokenColor => ({ hex, ansi256 });

export const DARK_PALETTE: ThemePalette = {
  fg: {
    primary: tok("#E6EDF3", 254),
    secondary: tok("#8B949E", 245),
    muted: tok("#484F58", 239),
  },
  accent: { brand: tok("#4FB3A9", 73), plan: tok("#A371F7", 141) },
  sem: {
    ok: tok("#3FB950", 71),
    warn: tok("#D29922", 178),
    orange: tok("#DB6D28", 166),
    danger: tok("#F85149", 203),
  },
  surface: { subtle: tok("#161B22", 234) },
};

export const LIGHT_PALETTE: ThemePalette = {
  fg: {
    primary: tok("#1F2328", 235),
    secondary: tok("#57606A", 241),
    muted: tok("#9CA3AF", 247),
  },
  accent: { brand: tok("#1F7A72", 30), plan: tok("#8250DF", 98) },
  sem: {
    ok: tok("#1A7F37", 28),
    warn: tok("#9A6700", 136),
    orange: tok("#BC4C00", 130),
    danger: tok("#CF222E", 160),
  },
  surface: { subtle: tok("#F6F8FA", 255) },
};

/** Flatten a palette to the plain-hex ThemeTokens shape. */
export function tokensOf(palette: ThemePalette): ThemeTokens {
  return {
    fg: {
      primary: palette.fg.primary.hex,
      secondary: palette.fg.secondary.hex,
      muted: palette.fg.muted.hex,
    },
    accent: { brand: palette.accent.brand.hex, plan: palette.accent.plan.hex },
    sem: {
      ok: palette.sem.ok.hex,
      warn: palette.sem.warn.hex,
      orange: palette.sem.orange.hex,
      danger: palette.sem.danger.hex,
    },
    surface: { subtle: palette.surface.subtle.hex },
  };
}

/** Find a TokenColor by hex across the palette (used by ansi()). */
function findToken(palette: ThemePalette, hex: string): TokenColor | undefined {
  const all: TokenColor[] = [
    palette.fg.primary,
    palette.fg.secondary,
    palette.fg.muted,
    palette.accent.brand,
    palette.accent.plan,
    palette.sem.ok,
    palette.sem.warn,
    palette.sem.orange,
    palette.sem.danger,
    palette.surface.subtle,
  ];
  return all.find((t) => t.hex.toLowerCase() === hex.toLowerCase());
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function resolveTheme(opts: ResolveThemeOptions = {}): ResolvedTheme {
  const env = opts.env ?? process.env;
  if (env.NO_COLOR !== undefined) {
    return {
      mode: "none",
      tokens: tokensOf(DARK_PALETTE),
      palette: DARK_PALETTE,
      ansi: (_color, text) => text,
    };
  }
  const envTheme = env.CAPSA_THEME?.trim().toLowerCase();
  const requested =
    envTheme === "dark" || envTheme === "light"
      ? envTheme
      : opts.palette
        ? (opts.configTheme === "light" ? "light" : "dark")
        : opts.configTheme && opts.configTheme !== "auto" && (opts.configTheme === "dark" || opts.configTheme === "light")
          ? opts.configTheme
          : opts.terminalBackground ?? "dark";
  const mode: "dark" | "light" = requested === "light" ? "light" : "dark";
  const base = opts.palette ?? (mode === "dark" ? DARK_PALETTE : LIGHT_PALETTE);
  const palette = opts.overrides ? applyPaletteOverrides(base, opts.overrides) : base;
  const truecolor = env.COLORTERM === "truecolor";
  return {
    mode,
    tokens: tokensOf(palette),
    palette,
    ansi: (color, text) => {
      const token = findToken(palette, color);
      if (!token) return text;
      if (truecolor) {
        const [r, g, b] = hexToRgb(token.hex);
        return `\x1b[38;2;${r};${g};${b}m${text}\x1b[0m`;
      }
      return `\x1b[38;5;${token.ansi256}m${text}\x1b[0m`;
    },
  };
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** Approximate a 6-digit hex color with the xterm 256-color cube. */
export function hexToAnsi256(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  const q = (v: number): number => Math.round((v / 255) * 5);
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

function colorFromHex(hex: string): TokenColor | null {
  if (!HEX_RE.test(hex)) return null;
  return { hex: hex.toLowerCase(), ansi256: hexToAnsi256(hex) };
}

/** Merge hex overrides onto a base palette (returns the base object when nothing changes). */
export function applyPaletteOverrides(base: ThemePalette, overrides: ThemePaletteOverrides): ThemePalette {
  const next: ThemePalette = {
    fg: { ...base.fg },
    accent: { ...base.accent },
    sem: { ...base.sem },
    surface: { ...base.surface },
  };
  const set = (group: Record<string, TokenColor>, key: string, value: unknown): void => {
    if (typeof value !== "string") return;
    const color = colorFromHex(value.trim());
    if (color) group[key] = color;
  };
  if (overrides.fg) for (const [k, v] of Object.entries(overrides.fg)) set(next.fg as unknown as Record<string, TokenColor>, k, v);
  if (overrides.accent) for (const [k, v] of Object.entries(overrides.accent)) set(next.accent as unknown as Record<string, TokenColor>, k, v);
  if (overrides.sem) for (const [k, v] of Object.entries(overrides.sem)) set(next.sem as unknown as Record<string, TokenColor>, k, v);
  if (overrides.surface) for (const [k, v] of Object.entries(overrides.surface)) set(next.surface as unknown as Record<string, TokenColor>, k, v);
  return next;
}

/** Parse a theme override document (YAML or JSON) into hex overrides. */
export function parseThemeOverrides(raw: unknown): { overrides: ThemePaletteOverrides; base?: "dark" | "light"; warnings: string[] } {
  const warnings: string[] = [];
  const overrides: ThemePaletteOverrides = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { overrides, warnings: ["theme: expected a mapping of token groups"] };
  }
  const doc = raw as Record<string, unknown>;
  const root = typeof doc.colors === "object" && doc.colors !== null ? (doc.colors as Record<string, unknown>) : doc;
  const base = doc.base === "light" ? "light" : doc.base === "dark" ? "dark" : undefined;
  const readGroup = (name: string, allowed: readonly string[]): void => {
    const group = root[name];
    if (group === undefined) return;
    if (typeof group !== "object" || group === null || Array.isArray(group)) {
      warnings.push(`theme: '${name}' must be a mapping`);
      return;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(group as Record<string, unknown>)) {
      if (!allowed.includes(key)) continue;
      const hex = typeof value === "string" ? value : typeof value === "object" && value !== null && typeof (value as { hex?: unknown }).hex === "string" ? String((value as { hex: string }).hex) : undefined;
      if (!hex || !HEX_RE.test(hex.trim())) {
        warnings.push(`theme: ${name}.${key} must be a #RRGGBB hex color`);
        continue;
      }
      out[key] = hex.trim().toLowerCase();
    }
    if (Object.keys(out).length > 0) (overrides as Record<string, unknown>)[name] = out;
  };
  readGroup("fg", ["primary", "secondary", "muted"]);
  readGroup("accent", ["brand", "plan"]);
  readGroup("sem", ["ok", "warn", "orange", "danger"]);
  readGroup("surface", ["subtle"]);
  return { overrides, ...(base ? { base } : {}), warnings };
}

export interface LoadedTheme {
  palette: ThemePalette;
  overrides: ThemePaletteOverrides;
  base: "dark" | "light";
  warnings: string[];
}

/** Load a theme override file (`themes/<name>.yaml|yml|json`) merged onto the dark or light base palette. */
export function loadThemeFile(filePath: string, fallbackBase: "dark" | "light" = "dark"): LoadedTheme | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = parseYaml(readFileSync(filePath, "utf8")) as unknown;
    const parsed = parseThemeOverrides(raw);
    const base = parsed.base ?? fallbackBase;
    const basePalette = base === "light" ? LIGHT_PALETTE : DARK_PALETTE;
    return {
      palette: applyPaletteOverrides(basePalette, parsed.overrides),
      overrides: parsed.overrides,
      base,
      warnings: parsed.warnings,
    };
  } catch (err) {
    return { palette: DARK_PALETTE, overrides: {}, base: fallbackBase, warnings: [`theme: ${err instanceof Error ? err.message : String(err)}`] };
  }
}

/** Resolve a named custom theme from a themes directory (yaml/yml/json). */
export function loadNamedTheme(themesDir: string, name: string, fallbackBase: "dark" | "light" = "dark"): LoadedTheme | null {
  for (const ext of [".yaml", ".yml", ".json"]) {
    const file = `${themesDir}/${name}${ext}`;
    if (!existsSync(file)) continue;
    return loadThemeFile(file, fallbackBase);
  }
  return null;
}

export function contrastRatio(hex1: string, hex2: string): number {
  const luminance = (hex: string): number => {
    const channels = hexToRgb(hex).map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const l1 = luminance(hex1);
  const l2 = luminance(hex2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export const CONTRAST_MIN = 4.5;
