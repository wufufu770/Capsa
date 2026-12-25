import type {
  AgentEvent,
  HarnessAdapter,
  HarnessCapabilities,
  SandboxLevel,
  SecurityBadge,
} from "@capsa/shared-types";

export type EvidenceSource = "runtime_observed" | "harness_reported";

export interface EvidenceClaim {
  readonly source: EvidenceSource;
  readonly kind: string;
  readonly text: string;
  readonly independentlyVerified: boolean;
}

export interface AdapterSession {
  readonly adapterId: string;
  readonly badge: SecurityBadge;
  readonly events: AgentEvent[];
}

export type TaskRisk = "read" | "write" | "high";

export interface NegotiatedCapabilities extends HarnessCapabilities {
  readonly adapterId: string;
  readonly lockedVersion: string;
}

export interface ExternalAdapter extends HarnessAdapter {
  readonly lockedVersion: string;
  readonly launchArgv: readonly string[];
}

export function isExternalAdapter(id: string): boolean {
  return id !== "native";
}

export function sessionBadgeForAdapter(
  adapterId: string,
  sandboxBadge: SecurityBadge,
): SecurityBadge {
  if (isExternalAdapter(adapterId)) return "External Isolated";
  return sandboxBadge === "Native Secure" ? "Native Secure" : "Limited";
}

export function sandboxAllowsExternalWrite(input: {
  readonly permissionEnforcement: HarnessCapabilities["permission_enforcement"];
  readonly sandboxLevel: SandboxLevel;
  readonly risk: TaskRisk;
}): boolean {
  const weakPermission =
    input.permissionEnforcement === "best_effort" || input.permissionEnforcement === "none";
  const weakSandbox = input.sandboxLevel === "limited" || input.sandboxLevel === "none";
  if (weakPermission && weakSandbox && (input.risk === "write" || input.risk === "high")) {
    return false;
  }
  return true;
}
