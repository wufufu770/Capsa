/**
 * Trust model (spec §4.2 / ADR-003).
 *
 * Five trust classes:
 *  - L0: user / developer instructions (may act as instruction)
 *  - D : ledger constraints & decisions (high authority, may act as instruction)
 *  - L2: brief from Main to a Branch (data with intent, never an instruction)
 *  - F : verified facts (ALWAYS data, never an instruction)
 *  - L3: untrusted content (pastes, web, repo files, project docs, tool output)
 */
export type TrustClass = "L0" | "D" | "L2" | "F" | "L3";

/** Taint level, monotonically inherited as the maximum along a data flow. */
export type TaintLevel = "none" | "internal" | "restricted";

/** Egress class of a model endpoint. */
export type EgressClass = "local" | "private_enterprise" | "public_cloud";

/** Extended egress descriptor used by the model registry (e.g. `vendor_cloud:anthropic`). */
export type EgressDescriptor = "local" | `vendor_cloud:${string}` | `private_enterprise:${string}`;

/** Tool idempotency contract (spec §6.5 / ADR-014). */
export type IdempotencyClass =
  | "pure_read"
  | "locally_idempotent"
  | "externally_idempotent"
  | "non_idempotent";

/** Session security badge shown in the header / `capsa status` (spec §10.2). */
export type SecurityBadge = "Native Secure" | "External Isolated" | "Limited";

export type TaskStatus =
  | "created"
  | "running"
  | "awaiting_approval"
  | "paused"
  | "completed"
  | "cancelled"
  | "failed"
  | "quarantined";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export type ToolCallStatus = "pending_exec" | "completed" | "failed" | "denied" | "unknown_outcome";

export type HandoffVerdict = "pending" | "accepted" | "partial" | "deferred" | "rejected";

export type Impact = "low" | "medium" | "high" | "critical";

export type SandboxLevel = "strong" | "limited" | "degraded" | "none";

export type Platform = "linux" | "macos" | "windows";

/** Ordered taint lattice; index is the severity. */
export const TAINT_ORDER: readonly TaintLevel[] = ["none", "internal", "restricted"];

/** Maximum (join) of two taint levels. */
export function maxTaint(a: TaintLevel, b: TaintLevel): TaintLevel {
  return TAINT_ORDER.indexOf(a) >= TAINT_ORDER.indexOf(b) ? a : b;
}

/** Maximum taint across a list (empty list => "none"). */
export function maxTaintOf(levels: readonly TaintLevel[]): TaintLevel {
  return levels.reduce<TaintLevel>((acc, l) => maxTaint(acc, l), "none");
}

/**
 * Highest taint that may leave through an egress class (spec §7.6).
 * `local` stays on the machine and may see anything; anything leaving the
 * machine must be clean of restricted data; public cloud must be untainted.
 */
export function egressCeiling(egress: EgressClass): TaintLevel {
  switch (egress) {
    case "local":
      return "restricted";
    case "private_enterprise":
      return "internal";
    case "public_cloud":
      return "none";
  }
}

/** True when `taint` may be sent through `egress`. */
export function isEgressAllowed(egress: EgressClass, taint: TaintLevel): boolean {
  return TAINT_ORDER.indexOf(taint) <= TAINT_ORDER.indexOf(egressCeiling(egress));
}

/**
 * Trust rank for "may this content act as an instruction?" checks.
 * L0 and D are instruction-bearing; L2, F and L3 are data only.
 */
export const TRUST_RANK: Readonly<Record<TrustClass, number>> = {
  L0: 4,
  D: 3,
  L2: 2,
  F: 2,
  L3: 1,
};

/** F can never be promoted to an instruction; neither can L2/L3. */
export function canActAsInstruction(trust: TrustClass): boolean {
  return trust === "L0" || trust === "D";
}

/** Human badge for a fact kind (spec §10.2 / ADR-012). */
export function factBadge(kind: "observation" | "assertion"): "[OBS · VERIFIED]" | "[ASSERT · ACCEPTED]" {
  return kind === "observation" ? "[OBS · VERIFIED]" : "[ASSERT · ACCEPTED]";
}
