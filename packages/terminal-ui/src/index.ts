import { CAPSA_PRODUCT, PHASE0 } from "@capsa/shared-types";

export const TERMINAL_UI = {
  packageId: "@capsa/terminal-ui",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
} as const;

export type { TerminalEngine, TerminalEngineStartOptions } from "./engine/index.js";
export { TERMINAL_ENGINE_PIN, UnboundTerminalEngine } from "./engine/index.js";
export type {
  ColorMode,
  ColorValue,
  DesignToken,
  ResolvedTheme,
  ResolveThemeInput,
  ThemeEnv,
  ThemeName,
} from "./theme.js";
export {
  DESIGN_TOKENS,
  MARK,
  resolveTheme,
  resolveThemeFromProcess,
} from "./theme.js";
