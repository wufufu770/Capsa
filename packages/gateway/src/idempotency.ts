import { canonicalJson, sha256Hex } from "@capsa/state-store";
import type { IdempotencyClass } from "@capsa/shared-types";

/**
 * Idempotency keys (spec §6.5 / ADR-014).
 *
 * The key is derived from the logical call identity - task, agent, call
 * sequence, tool and canonical args - so a retry of the same call maps to the
 * same key, while two distinct calls (even with identical args) do not collide.
 */
export function computeIdempotencyKey(input: {
  taskId: string;
  agentId: string;
  callSeq: number;
  toolName: string;
  args: Record<string, unknown>;
}): string {
  return sha256Hex(
    [input.taskId, input.agentId, String(input.callSeq), input.toolName, canonicalJson(input.args)].join("\u0000"),
  );
}

/** Recovery action for a pending_exec row, by idempotency class (spec §6.5). */
export function recoveryAction(idempotencyClass: IdempotencyClass): "retry" | "verify_local" | "retry_with_key" | "manual_verify" {
  switch (idempotencyClass) {
    case "pure_read":
      return "retry";
    case "locally_idempotent":
      return "verify_local";
    case "externally_idempotent":
      return "retry_with_key";
    case "non_idempotent":
      return "manual_verify";
  }
}

/** Whether a failed attempt may be retried automatically. */
export function isRetryableFailure(idempotencyClass: IdempotencyClass, outcome: "error" | "timeout" | "unknown"): boolean {
  if (outcome === "error") return true;
  // Timeout/unknown means the side effect may or may not have happened.
  return idempotencyClass === "pure_read" || idempotencyClass === "externally_idempotent";
}
