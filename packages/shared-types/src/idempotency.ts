import { createHash } from "node:crypto";
import { CapsaError } from "./errors.js";
import type { IdempotencyClass, RecoveryAction } from "./unions.js";

/**
 * §6.5 recovery table. This is the contract, not a Tool Gateway.
 * `non_idempotent` never auto-retries.
 */
const RECOVERY_BY_CLASS: Readonly<Record<IdempotencyClass, RecoveryAction>> = {
  pure_read: "auto_retry",
  locally_idempotent: "verify_local_post_state",
  externally_idempotent: "retry_with_remote_idempotency_key",
  non_idempotent: "require_human_decision",
};

export function recoveryActionFor(idempotencyClass: IdempotencyClass): RecoveryAction {
  return RECOVERY_BY_CLASS[idempotencyClass];
}

/** `sha256(task_id + ":" + agent_id + ":" + call_seq)` as 64 lowercase hex characters. */
export function idempotencyKey(taskId: string, agentId: string, callSeq: number): string {
  if (!Number.isInteger(callSeq) || callSeq < 0) {
    throw new CapsaError("INVALID_IDEMPOTENCY_KEY", "callSeq must be a non-negative integer.");
  }
  return createHash("sha256").update(`${taskId}:${agentId}:${callSeq}`, "utf8").digest("hex");
}
