import type { GrantDecision } from "@capsa/shared-types";
import { globMatch } from "./policy.js";

/** Session approval is stored as `allow_ttl` for the life of the task. */
export type ApprovalChoice = "allow_once" | "allow_session" | "deny" | "deny_with_reason";

export function storedGrantDecision(choice: ApprovalChoice): GrantDecision {
  if (choice === "allow_session") return "allow_ttl";
  return choice;
}

export interface GrantView {
  readonly grantId: string;
  readonly scopePattern: string;
  readonly actionKind: string;
  readonly decision: GrantDecision;
  readonly reason: string | null;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

export type GrantEffect =
  | { readonly effect: "none" }
  | {
      readonly effect: "allow";
      readonly grantId: string;
      readonly consume: boolean;
    }
  | {
      readonly effect: "deny";
      readonly grantId: string;
      readonly reason: string;
    };

function active(grant: GrantView, now: string): boolean {
  if (grant.revokedAt !== null) return false;
  if (grant.expiresAt !== null && grant.expiresAt <= now) return false;
  return true;
}

function matches(grant: GrantView, actionKind: string, target: string): boolean {
  if (grant.actionKind !== "*" && grant.actionKind !== actionKind) return false;
  return globMatch(grant.scopePattern, target);
}

/**
 * Deny grants outrank allows. `allow_once` is consumed by the caller after a match.
 * `allow_session` is the `allow_ttl` row with no expiry.
 */
export function evaluateGrants(input: {
  grants: readonly GrantView[];
  actionKind: string;
  target: string;
  now: string;
}): GrantEffect {
  const matching = input.grants.filter(
    (grant) => active(grant, input.now) && matches(grant, input.actionKind, input.target),
  );
  const denial = matching.find(
    (grant) => grant.decision === "deny" || grant.decision === "deny_with_reason",
  );
  if (denial) {
    return {
      effect: "deny",
      grantId: denial.grantId,
      reason: denial.reason ?? denial.decision,
    };
  }
  const allow = matching.find(
    (grant) => grant.decision === "allow_once" || grant.decision === "allow_ttl",
  );
  if (!allow) return { effect: "none" };
  return {
    effect: "allow",
    grantId: allow.grantId,
    consume: allow.decision === "allow_once",
  };
}
