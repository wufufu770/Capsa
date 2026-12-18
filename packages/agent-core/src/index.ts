import { CAPSA_PRODUCT, PHASE0, type ToolDefinition } from "@capsa/shared-types";

export const AGENT_CORE = {
  packageId: "@capsa/agent-core",
  phase: PHASE0,
  product: CAPSA_PRODUCT.name,
  /** The tool list is fixed when a task starts. Phase 0 registers no tools. */
  staticToolSurface: true,
} as const;

export type { ToolDefinition };

export function describeAgentCore(): typeof AGENT_CORE {
  return AGENT_CORE;
}
