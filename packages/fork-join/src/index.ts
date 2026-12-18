import { CAPSA_PRODUCT, PHASE0 } from "@capsa/shared-types";

export const FORK_JOIN = {
  packageId: "@capsa/fork-join",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
  /** The extension is not registered. Enabling it is a later phase. */
  enabled: false,
  maxDelegationDepth: 0,
} as const;

export function describeForkJoin(): typeof FORK_JOIN {
  return FORK_JOIN;
}
