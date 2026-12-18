import { CAPSA_PRODUCT, CapsaError } from "@capsa/shared-types";

export const MARK = CAPSA_PRODUCT.mark;

export type ThemeName = "auto" | "dark" | "light";
export type ColorMode = "dark" | "light" | "no_color";

export interface ColorValue {
  readonly hex: string;
  readonly ansi256: number;
}

export interface DesignToken {
  readonly id: string;
  readonly purpose: string;
  readonly dark: ColorValue;
  readonly light: ColorValue;
  readonly noColor: string;
}

export const DESIGN_TOKENS = {
  fgPrimary: token(
    "fg.primary",
    "正文、用户输入、核心结论",
    ["#E6EDF3", 254],
    ["#1F2328", 235],
    "默认前景色",
  ),
  fgSecondary: token(
    "fg.secondary",
    "元信息、文件路径、时间戳",
    ["#8B949E", 245],
    ["#57606A", 241],
    "普通文本",
  ),
  fgMuted: token(
    "fg.muted",
    "折叠思考摘要、细分隔线",
    ["#484F58", 239],
    ["#9CA3AF", 247],
    "Dim / 细线",
  ),
  accentBrand: token(
    "accent.brand",
    "品牌标记、当前焦点、光标、EXEC 胶囊、选中项",
    [CAPSA_PRODUCT.accentDark, 73],
    [CAPSA_PRODUCT.accentLight, 30],
    "Bold + 反显",
  ),
  accentPlan: token(
    "accent.plan",
    "PLAN 只读模式胶囊",
    ["#A371F7", 141],
    ["#8250DF", 98],
    "[PLAN] 粗体",
  ),
  semOk: token(
    "sem.ok",
    "Headroom Green、ALLOW、成功、diff 新增行",
    ["#3FB950", 71],
    ["#1A7F37", 28],
    "✓ / +",
  ),
  semWarn: token(
    "sem.warn",
    "Headroom Yellow、ASK、警告、limited 沙箱",
    ["#D29922", 178],
    ["#9A6700", 136],
    "◆ / !",
  ),
  semOrange: token(
    "sem.orange",
    "Headroom Orange、medium 风险",
    ["#DB6D28", 166],
    ["#BC4C00", 130],
    "[!]",
  ),
  semDanger: token(
    "sem.danger",
    "Headroom Red、DENY、失败、diff 删除行",
    ["#F85149", 203],
    ["#CF222E", 160],
    "✕ / -",
  ),
  surfaceSubtle: token(
    "surface.subtle",
    "内联审批卡片、浮层选中行",
    ["#161B22", 234],
    ["#F6F8FA", 255],
    "左侧 │ 标示",
  ),
} as const satisfies Record<string, DesignToken>;

export interface ThemeEnv {
  readonly NO_COLOR?: string;
  readonly CAPSA_THEME?: string;
  readonly COLORTERM?: string;
}

export interface ResolveThemeInput {
  readonly requested?: ThemeName;
  readonly env?: ThemeEnv;
  /** Supplied by the rendering engine after an OSC 11 probe. Phase 0 does not probe. */
  readonly detectedBackground?: "dark" | "light";
}

export interface ResolvedTheme {
  readonly mode: ColorMode;
  readonly source:
    | "NO_COLOR"
    | "CAPSA_THEME"
    | "requested"
    | "detected-background"
    | "auto-default";
  readonly truecolor: boolean;
  readonly accentHex: string | null;
}

export function resolveTheme(input: ResolveThemeInput = {}): ResolvedTheme {
  const env = input.env ?? {};
  const truecolor = env.COLORTERM === "truecolor";
  if (env.NO_COLOR !== undefined) {
    return { mode: "no_color", source: "NO_COLOR", truecolor, accentHex: null };
  }
  const fromEnv = env.CAPSA_THEME === undefined ? undefined : parseThemeName(env.CAPSA_THEME);
  const requested = fromEnv ?? input.requested ?? "auto";
  if (requested === "dark" || requested === "light") {
    return {
      mode: requested,
      source: fromEnv === undefined ? "requested" : "CAPSA_THEME",
      truecolor,
      accentHex: requested === "dark" ? CAPSA_PRODUCT.accentDark : CAPSA_PRODUCT.accentLight,
    };
  }
  if (input.detectedBackground !== undefined) {
    return {
      mode: input.detectedBackground,
      source: "detected-background",
      truecolor,
      accentHex:
        input.detectedBackground === "dark" ? CAPSA_PRODUCT.accentDark : CAPSA_PRODUCT.accentLight,
    };
  }
  return {
    mode: "dark",
    source: "auto-default",
    truecolor,
    accentHex: CAPSA_PRODUCT.accentDark,
  };
}

export function resolveThemeFromProcess(requested?: ThemeName): ResolvedTheme {
  const env: { NO_COLOR?: string; CAPSA_THEME?: string; COLORTERM?: string } = {};
  if (process.env.NO_COLOR !== undefined) env.NO_COLOR = process.env.NO_COLOR;
  if (process.env.CAPSA_THEME !== undefined) env.CAPSA_THEME = process.env.CAPSA_THEME;
  if (process.env.COLORTERM !== undefined) env.COLORTERM = process.env.COLORTERM;
  return resolveTheme(requested === undefined ? { env } : { requested, env });
}

function parseThemeName(value: string): ThemeName {
  if (value === "auto" || value === "dark" || value === "light") return value;
  throw new CapsaError(
    "INVALID_THEME",
    `CAPSA_THEME must be auto, dark, or light. Received "${value}".`,
  );
}

function token(
  id: string,
  purpose: string,
  dark: readonly [string, number],
  light: readonly [string, number],
  noColor: string,
): DesignToken {
  return {
    id,
    purpose,
    dark: { hex: dark[0], ansi256: dark[1] },
    light: { hex: light[0], ansi256: light[1] },
    noColor,
  };
}
