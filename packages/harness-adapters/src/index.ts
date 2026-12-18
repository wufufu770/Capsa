import { CAPSA_PRODUCT, type HarnessAdapter, PHASE0 } from "@capsa/shared-types";

export const HARNESS_ADAPTERS = {
  packageId: "@capsa/harness-adapters",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
  /** 外部 Harness Adapter 在 V0.3 接入。Phase 0 不提供可执行适配器。 */
  externalTerm: "外部 Harness Adapter",
} as const;

export type { HarnessAdapter };

export function listHarnessAdapters(): readonly HarnessAdapter[] {
  return [];
}
