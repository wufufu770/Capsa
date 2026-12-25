import {
  assertTaintFitsEgress,
  CAPSA_PRODUCT,
  type EgressClass,
  type IdempotencyClass,
  type PendingRecoveryPlan,
  recoveryActionFor,
  type TaintLevel,
} from "@capsa/shared-types";

export const GATEWAY = {
  packageId: "@capsa/gateway",
  phase: "phase1",
  product: CAPSA_PRODUCT.name,
} as const;

export { assertTaintFitsEgress, recoveryActionFor };

export function gateModelEgress(input: { taintLevel: TaintLevel; egressClass: EgressClass }): void {
  assertTaintFitsEgress(input);
}

export function planRecovery(input: {
  callId: string;
  idempotencyKey: string;
  idempotencyClass: IdempotencyClass;
}): PendingRecoveryPlan {
  const action = recoveryActionFor(input.idempotencyClass);
  return {
    callId: input.callId,
    idempotencyKey: input.idempotencyKey,
    idempotencyClass: input.idempotencyClass,
    action,
    requiresHuman: action === "require_human_decision",
  };
}

export type { StoredImage, ValidatedImage } from "./images.js";
export {
  assertDeclaredMime,
  detectImage,
  IMAGE_MAX_BYTES,
  ImageInputError,
  imageChannelText,
  storeImageArtifact,
} from "./images.js";
export type { BudgetLimits, ModelGatewayOptions } from "./model-gateway.js";
export { BudgetExhaustedError, SqliteModelGateway } from "./model-gateway.js";
export { isReadOnlyArgv, planSandboxMount } from "./plan-mode.js";
export type { MockStep, ModelProvider, ProviderEvent, ProviderMessage } from "./providers.js";
export {
  anthropicProvider,
  MockModelProvider,
  openAiProvider,
  ProviderRequestError,
  retryAfterMs,
} from "./providers.js";
export { redactPreservingLines, redactSecrets } from "./redact.js";
export type { ToolGatewayOptions, ToolTextResult } from "./tool-gateway.js";
export { SqliteToolGateway } from "./tool-gateway.js";
