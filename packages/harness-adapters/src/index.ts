import { CAPSA_PRODUCT, type HarnessAdapter } from "@capsa/shared-types";
import {
  createClaudeCodeAdapter,
  createCodexAdapter,
  createNativeAdapter,
  createOpenCodeAdapter,
  negotiateCapabilities,
} from "./adapters.js";
import { acceptVerificationEvidence, countAcceptedHarnessReported } from "./evidence.js";
import { isExternalAdapter, sandboxAllowsExternalWrite, sessionBadgeForAdapter } from "./types.js";

export const HARNESS_ADAPTERS = {
  packageId: "@capsa/harness-adapters",
  phase: "phase5",
  product: CAPSA_PRODUCT.name,
  /** 外部 Harness Adapter 在 V0.3 接入。 */
  externalTerm: "外部 Harness Adapter",
} as const;

export type { EvidenceClaim, EvidenceSource, ExternalAdapter, TaskRisk } from "./types.js";
export type { HarnessAdapter };
export {
  acceptVerificationEvidence,
  countAcceptedHarnessReported,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createNativeAdapter,
  createOpenCodeAdapter,
  isExternalAdapter,
  negotiateCapabilities,
  sandboxAllowsExternalWrite,
  sessionBadgeForAdapter,
};

export function listHarnessAdapters(): readonly HarnessAdapter[] {
  return [
    createNativeAdapter(),
    createOpenCodeAdapter(),
    createCodexAdapter(),
    createClaudeCodeAdapter(),
  ];
}

export function getHarnessAdapter(id: string): HarnessAdapter | undefined {
  return listHarnessAdapters().find((adapter) => adapter.id === id);
}
