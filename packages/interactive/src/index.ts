import { CAPSA_PRODUCT, type TrustClass } from "@capsa/shared-types";

export const INTERACTIVE = {
  packageId: "@capsa/interactive",
  phase: "phase2",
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
export { completeAt, expandAtFiles, parseComposer, tagShellOutput } from "./composer.js";
export type { ControlEvent } from "./control.js";
export { ControlPlane } from "./control.js";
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
