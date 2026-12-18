import {
  assertTaintFitsEgress,
  CAPSA_PRODUCT,
  type EgressClass,
  type IdempotencyClass,
  type PendingRecoveryPlan,
  PHASE0,
  Phase0BoundaryError,
  recoveryActionFor,
  type TaintLevel,
  type ToolGateway,
} from "@capsa/shared-types";

export const GATEWAY = {
  packageId: "@capsa/gateway",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
} as const;

export { assertTaintFitsEgress, recoveryActionFor };

/** Pure egress ceiling check used by the future Model Gateway. This does not contact a provider. */
export function gateModelEgress(input: { taintLevel: TaintLevel; egressClass: EgressClass }): void {
  assertTaintFitsEgress(input);
}

/** Classify one `pending_exec` row. This does not retry the tool. */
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

/** Placeholder that refuses calls. It is not a Tool Gateway implementation. */
export function unimplementedToolGateway(): ToolGateway {
  return {
    async invoke() {
      throw new Phase0BoundaryError("ToolGateway.invoke");
    },
    async recoverPendingExecutions() {
      throw new Phase0BoundaryError("ToolGateway.recoverPendingExecutions");
    },
  };
}
