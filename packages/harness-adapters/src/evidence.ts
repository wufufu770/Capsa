import type { EvidenceClaim } from "./types.js";

export interface EvidenceDecision {
  readonly accepted: boolean;
  readonly asObservation: boolean;
  readonly reason: string;
}

/**
 * `harness_reported` claims never become verification evidence.
 * Only independently verified runtime observations qualify.
 */
export function acceptVerificationEvidence(claim: EvidenceClaim): EvidenceDecision {
  if (claim.source === "harness_reported") {
    return {
      accepted: false,
      asObservation: false,
      reason: "harness_reported claims are L3 and never qualify as F:observation.",
    };
  }
  if (claim.source !== "runtime_observed" || claim.independentlyVerified !== true) {
    return {
      accepted: false,
      asObservation: false,
      reason: "Only independently verified filesystem, git, or sandbox evidence can qualify.",
    };
  }
  return {
    accepted: true,
    asObservation: true,
    reason: "runtime_observed evidence was independently verified.",
  };
}

export function countAcceptedHarnessReported(claims: readonly EvidenceClaim[]): number {
  return claims.filter(
    (claim) => claim.source === "harness_reported" && acceptVerificationEvidence(claim).accepted,
  ).length;
}
