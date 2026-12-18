import { pathInSet } from "./paths.js";
import {
  type CapsuleItemRef,
  type ClaimVerification,
  DEFAULT_HIGH_PATHS,
  type HandoffClaim,
  type Impact,
  type RuleDecision,
} from "./types.js";

const RANK: Record<Impact, number> = { low: 0, medium: 1, high: 2 };

export function maxImpact(left: Impact, right: Impact): Impact {
  return RANK[left] >= RANK[right] ? left : right;
}

export interface LedgerPin {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly rangeSha256: string;
  readonly status: string;
}

export function claimImpact(input: {
  readonly claim: HandoffClaim;
  readonly verification: ClaimVerification;
  readonly criticalScope: readonly string[];
  readonly highPaths: readonly string[];
  readonly ledgerPins: readonly LedgerPin[];
}): Impact {
  const path = input.verification.path ?? "";
  let raised: Impact = "low";
  if (path.length > 0 && pathInSet(path, input.criticalScope)) raised = "high";
  if (path.length > 0 && pathInSet(path, input.highPaths)) raised = "high";
  if (conflicts(input.verification, input.ledgerPins)) raised = "high";
  return maxImpact(input.claim.declaredImpact, raised);
}

function conflicts(verification: ClaimVerification, pins: readonly LedgerPin[]): boolean {
  const path = verification.path;
  const hash = verification.rangeSha256;
  const startLine = verification.startLine;
  const endLine = verification.endLine;
  if (!path || !hash || startLine === undefined || endLine === undefined) return false;
  return pins.some((pin) => {
    if (pin.status !== "active" || pin.path !== path) return false;
    const overlaps = pin.startLine <= endLine && startLine <= pin.endLine;
    return overlaps && pin.rangeSha256 !== hash;
  });
}

export function staleItemIds(
  items: readonly CapsuleItemRef[],
  current: ReadonlyMap<string, { readonly rev: number; readonly status: string }>,
): Set<string> {
  const stale = new Set<string>();
  for (const item of items) {
    const now = current.get(item.id);
    if (now === undefined || now.status !== "active" || now.rev !== item.rev) stale.add(item.id);
  }
  return stale;
}

export function decideRules(input: {
  readonly claims: readonly HandoffClaim[];
  readonly verification: readonly ClaimVerification[];
  readonly hardStale: boolean;
  readonly staleIds: ReadonlySet<string>;
  readonly knownItemIds: ReadonlySet<string>;
  readonly criticalScope: readonly string[];
  readonly highPaths?: readonly string[];
  readonly ledgerPins: readonly LedgerPin[];
}): RuleDecision[] {
  const byId = new Map(input.verification.map((item) => [item.claimId, item]));
  const highPaths = input.highPaths ?? DEFAULT_HIGH_PATHS;
  return input.claims.map((claim) => {
    const verification = byId.get(claim.claimId) ?? {
      claimId: claim.claimId,
      status: "unverifiable" as const,
      method: "none" as const,
      notes: "missing",
      invalidRef: false,
    };
    const effectiveImpact = claimImpact({
      claim,
      verification,
      criticalScope: input.criticalScope,
      highPaths,
      ledgerPins: input.ledgerPins,
    });
    const depends = claim.dependsOn;
    if (
      verification.status === "refuted" ||
      input.hardStale ||
      depends === null ||
      (depends ?? []).some((id) => !input.knownItemIds.has(id))
    ) {
      return {
        claimId: claim.claimId,
        disposition: "AUTO_REJECT" as const,
        effectiveImpact,
        reason: input.hardStale ? "hard_stale" : verification.notes || "rejected",
      };
    }
    const hitsStale = (depends ?? []).some((id) => input.staleIds.has(id));
    const quote = claim.quote ?? "";
    const accept =
      claim.claimType === "observed" &&
      quote.length > 0 &&
      effectiveImpact !== "high" &&
      verification.status === "verified" &&
      verification.method === "quote_match" &&
      !verification.invalidRef &&
      !input.hardStale &&
      !hitsStale &&
      !conflicts(verification, input.ledgerPins);
    if (accept) {
      return {
        claimId: claim.claimId,
        disposition: "AUTO_ACCEPT_OBSERVATION" as const,
        effectiveImpact,
        reason: "AUTO_OBS_01",
      };
    }
    const defer =
      hitsStale ||
      (effectiveImpact === "high" && verification.status === "unverifiable") ||
      (claim.claimType === "hypothesis" && verification.status === "unverifiable");
    if (defer) {
      return {
        claimId: claim.claimId,
        disposition: "AUTO_DEFER" as const,
        effectiveImpact,
        reason: hitsStale ? "item_stale" : "deferred",
      };
    }
    return {
      claimId: claim.claimId,
      disposition: "PENDING" as const,
      effectiveImpact,
      reason: "pending",
    };
  });
}
