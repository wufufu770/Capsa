import type { HandoffClaim, Impact } from "@capsa/shared-types";
import { isHighImpact, type StageAClaimResult } from "./verifier.ts";

/**
 * Deterministic Rule Engine (spec §5.5). Zero model tokens.
 *
 * Dispositions:
 *  - AUTO_REJECT               : never reaches Stage B, never enters the ledger
 *  - AUTO_ACCEPT_OBSERVATION   : verified full-line observation with non-high impact
 *  - AUTO_DEFER                : kept in handoffs, no Stage B
 *  - PENDING                   : handed to independent Stage B reconcile
 */
export type RuleDisposition = "AUTO_REJECT" | "AUTO_ACCEPT_OBSERVATION" | "AUTO_DEFER" | "PENDING";

export interface RuleInput {
  claim: HandoffClaim;
  verification: StageAClaimResult;
  /** True when constraints_version changed since Fork (spec §4.7). */
  hardStale: boolean;
  /** Capsule items currently revoked / superseded / needs_reverify / rev changed. */
  staleItemIds: Set<string>;
  /** All known ledger item ids for depends_on validation (M12). */
  knownItemIds: Set<string>;
  /** Structural conflict with existing Ledger F (same path, overlapping range, different hash). */
  hasConflict?: boolean;
}

export interface RuleVerdict {
  disposition: RuleDisposition;
  ruleId: string;
  reason: string;
}

export function classifyClaim(input: RuleInput): RuleVerdict {
  const { claim, verification } = input;
  const claimType = claim.claimType ?? (claim.kind === "observation" ? "observed" : "inferred");

  // --- 1. AUTO_REJECT -------------------------------------------------------
  if (verification.status === "refuted") {
    return { disposition: "AUTO_REJECT", ruleId: "AUTO_REJ_01", reason: `verification refuted: ${verification.reason}` };
  }
  if (input.hardStale) {
    return { disposition: "AUTO_REJECT", ruleId: "AUTO_REJ_02", reason: "hard_stale: constraints_version changed since fork" };
  }
  if (!Array.isArray(claim.dependsOn)) {
    return { disposition: "AUTO_REJECT", ruleId: "AUTO_REJ_03", reason: "depends_on is null or missing" };
  }
  for (const dep of claim.dependsOn) {
    if (!input.knownItemIds.has(dep)) {
      return { disposition: "AUTO_REJECT", ruleId: "AUTO_REJ_04", reason: `depends_on references unknown item_id: ${dep}` };
    }
  }

  // --- 2. AUTO_ACCEPT_OBSERVATION ------------------------------------------
  const quote = claim.evidenceRefs.find((r) => r.quote && r.quote.trim().length > 0)?.quote;
  const itemStaleHit = claim.dependsOn.some((d) => input.staleItemIds.has(d));
  if (
    claimType === "observed" &&
    claim.kind === "observation" &&
    !!quote &&
    !isHighImpact(verification.effectiveImpact) &&
    verification.status === "verified" &&
    verification.method === "quote_match" &&
    !itemStaleHit &&
    !input.hasConflict
  ) {
    return { disposition: "AUTO_ACCEPT_OBSERVATION", ruleId: "AUTO_OBS_01", reason: "verified full-line observation with non-high impact" };
  }

  // --- 3. AUTO_DEFER --------------------------------------------------------
  // Hard rule: a claim without any evidence reference cannot be promoted
  // to verified facts / Task Anchor; downgrade to unverified assumption (AUTO_DEFER).
  if (claim.evidenceRefs.length === 0) {
    return {
      disposition: "AUTO_DEFER",
      ruleId: "AUTO_DEF_NO_EVIDENCE",
      reason: "missing evidence_refs; downgraded to unverified assumption and blocked from Task Anchor",
    };
  }
  if (itemStaleHit) {
    return { disposition: "AUTO_DEFER", ruleId: "AUTO_DEF_01", reason: "item_stale: depends_on intersects invalidated capsule items" };
  }
  if (isHighImpact(verification.effectiveImpact) && (verification.status === "unverifiable" || verification.status === "needs_reverify")) {
    return { disposition: "AUTO_DEFER", ruleId: "AUTO_DEF_02", reason: "high impact claim without deterministic verification" };
  }
  if (claimType === "hypothesis" && verification.status === "unverifiable") {
    return { disposition: "AUTO_DEFER", ruleId: "AUTO_DEF_03", reason: "hypothesis has no deterministic verifier" };
  }

  // --- 4. PENDING (independent Stage B) -------------------------------------
  return {
    disposition: "PENDING",
    ruleId: "PENDING_01",
    reason: describePending(claimType, verification.effectiveImpact, verification.status, !!input.hasConflict),
  };
}

function describePending(claimType: string, impact: Impact, status: string, conflict: boolean): string {
  if (conflict) return "structured conflict with existing ledger fact";
  if (isHighImpact(impact) && status === "verified") return "high-impact verified claim requires independent review";
  if (claimType === "inferred") return "inferred assertion with evidence requires independent review";
  return "claim requires independent Stage B review";
}

/** Public message emitted to Main after all claims are resolved (spec §5.5, ~20 tokens). */
export function handoffEventLine(handoffId: string, counts: { accepted: number; deferred: number; rejected: number; pending: number }): string {
  const shortId = handoffId.replace(/^handoff_?/, "");
  const parts: string[] = [];
  if (counts.accepted > 0) parts.push(`${counts.accepted} observations recorded to F`);
  if (counts.rejected > 0) parts.push(`${counts.rejected} auto-rejected`);
  if (counts.deferred > 0) parts.push(`${counts.deferred} auto-deferred`);
  if (counts.pending > 0) parts.push(`${counts.pending} pending review`);
  return `[System: Handoff #${shortId || handoffId} — ${parts.join(", ") || "no claims"} (ref: ${handoffId})]`;
}
