import { CAPSA_PRODUCT, type TrustClass } from "@capsa/shared-types";

export const INTERACTIVE = {
  packageId: "@capsa/interactive",
  phase: "phase3",
  product: CAPSA_PRODUCT.name,
  instructionFiles: [CAPSA_PRODUCT.instructionFile, CAPSA_PRODUCT.compatibleInstructionFile],
  /** CAPSA.md and AGENTS.md stay L3 until a person pins a hash. */
  defaultInstructionTrust: "L3" satisfies TrustClass,
} as const;

export function describeInteractive(): typeof INTERACTIVE {
  return INTERACTIVE;
}

export type { SlashResult, SlashSession } from "./commands.js";
export { activeTranscript, cancelTask, dispatchSlash, rememberUserMessage } from "./commands.js";
export type { ComposerInput, FileReference } from "./composer.js";
export {
  completeAt,
  expandAtFiles,
  expandAtImages,
  parseComposer,
  tagShellOutput,
} from "./composer.js";
export { buildContextPanel, contextPanelText } from "./context-panel.js";
export type { ControlEvent } from "./control.js";
export { ControlPlane } from "./control.js";
export type {
  DiscoveredInstruction,
  InstructionDiscovery,
  InstructionPin,
  InstructionResolution,
} from "./instructions.js";
export {
  confirmProjectInstruction,
  discoverProjectInstruction,
  instructionConfirmBar,
  materializeProjectInstruction,
  PROJECT_DOC_MAX_BYTES,
  projectGuidanceText,
  readInstructionPins,
  resolveProjectInstruction,
  writeInstructionPin,
} from "./instructions.js";
export type { ContextSlice, ModelCard, ModelRouting, ModelSwitch, Registry } from "./models.js";
export { BUILTIN_MODELS, loadRegistry, switchModel } from "./models.js";
export type { ModeTransition } from "./plan.js";
export { sandboxForMode, toolsForMode, transitionMode } from "./plan.js";
export type { RewindResult } from "./sessions.js";
export { forkSession, renameSession, rewindSession, searchSessions } from "./sessions.js";
export type { InterruptResult, TurnPhase, TurnState } from "./steer.js";
export { applyInterrupt, queueMessage } from "./steer.js";
export type { ContextTurn, ThinkingLevel } from "./thinking.js";
export {
  cycleThinking,
  reasoningBudget,
  stripReasoningForCompaction,
  sumReasoningTokens,
  THINKING_LEVELS,
  THINKING_TOKEN_BUDGET,
} from "./thinking.js";
export type { TodoStatus } from "./todos.js";
export { createTodo, editTodo, readTodos, removeTodo } from "./todos.js";
