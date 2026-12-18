import { CAPSA_PRODUCT, PHASE0, type TrustClass } from "@capsa/shared-types";

export const INTERACTIVE = {
  packageId: "@capsa/interactive",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
  instructionFiles: [CAPSA_PRODUCT.instructionFile, CAPSA_PRODUCT.compatibleInstructionFile],
  /** CAPSA.md and AGENTS.md stay L3 until a person pins a hash. Phase 0 does not pin. */
  defaultInstructionTrust: "L3" satisfies TrustClass,
} as const;

export function describeInteractive(): typeof INTERACTIVE {
  return INTERACTIVE;
}
