import { CAPSA_PRODUCT } from "@capsa/shared-types";

export const TERMINAL_UI = {
  packageId: "@capsa/terminal-ui",
  phase: "phase3",
  product: CAPSA_PRODUCT.name,
} as const;

export type { ApprovalDecision, ApprovalModel, ApprovalStep, DiffRow } from "./approval.js";
export { approvalStep, unifiedRows } from "./approval.js";
export type {
  GuardSignal,
  SignalSource,
  TaggedPaste,
  TerminalEngine,
  TerminalEngineStartOptions,
  TerminalModes,
  WorkspaceKey,
} from "./engine/index.js";
export {
  captureVirtual,
  guardTerminal,
  l3PasteTag,
  MemoryTerminal,
  openProcessEngine,
  PiTerminalEngine,
  readPaste,
  routeWorkspaceKey,
  TERMINAL_ENGINE_PIN,
  tagPaste,
  UnboundTerminalEngine,
} from "./engine/index.js";
export type {
  LedgerBadge,
  OverlayModel,
  SecurityBadge,
  SidebarBranch,
  SidebarLedgerLine,
  SidebarModel,
  ThinkingLabel,
  TodoLine,
  TranscriptEntry,
  WorkspaceModel,
} from "./layout.js";
export {
  headroomBand,
  headroomBar,
  ledgerBadgeLine,
  renderApproval,
  renderContextPanel,
  renderOverlay,
  renderWorkspace,
  SIDEBAR_MIN_COLUMNS,
  SIDEBAR_WIDTH,
  sidebarVisible,
  toggleSidebar,
} from "./layout.js";
export { containsAnsi, paint } from "./paint.js";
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
export { fit, visibleWidth } from "./width.js";
