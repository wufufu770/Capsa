import type { PolicyDecision } from "./contracts.ts";

/** Layered policy (spec §7.4 / ADR-006). */
export type PolicyLayer = "builtin" | "user" | "project";

export interface FilesystemPolicy {
  /** Glob allowlist; empty means "workspace only". */
  allow: string[];
  /** Glob denylist (always wins). */
  deny: string[];
  /** Paths whose content is `restricted` taint; merged into sandbox blacklist when not local. */
  restrictedPaths: string[];
}

export interface WritePolicy {
  allow: string[];
  deny: string[];
}

export interface CommandPolicyRule {
  pattern: string;
  decision: PolicyDecision;
}

export interface NetworkPolicy {
  allowDomains: string[];
  denyDomains: string[];
}

export interface SandboxPolicy {
  /** auto: use strong when available; strong: require strong sandbox (fail-closed); limited: allow limited mode. */
  mode: "auto" | "strong" | "limited";
  /** When false, runtime sandbox failure refuses execution instead of degrading to limited. */
  allowDegrade: boolean;
}

export interface ToolPolicy {
  default: PolicyDecision;
  allow: string[];
  deny: string[];
  ask: string[];
}

/**
 * User policy file (`~/.config/capsa/policy.yaml`).
 * Project policy (`.capsa/policy.yaml`) may only tighten.
 */
export interface PolicyDocument {
  filesystem?: Partial<FilesystemPolicy>;
  write?: Partial<WritePolicy>;
  commands?: { rules?: CommandPolicyRule[]; interpretersRequireAsk?: boolean };
  network?: Partial<NetworkPolicy>;
  tools?: Partial<ToolPolicy>;
  sandbox?: Partial<SandboxPolicy>;
  delegation?: {
    enabled?: boolean;
    maxLiveAgents?: number;
    maxSpawnsPerTask?: number;
    gateRatio?: number;
    gateCapTokens?: number;
  };
  budget?: {
    maxUsdPerTask?: number;
    maxUsdPerDay?: number;
    maxUsdPerProject?: number;
    /** Task TOKEN budget (unit: tokens). Undefined = no task token budget configured. */
    maxTokensPerTask?: number;
  };
}

export interface ResolvedPolicy {
  filesystem: FilesystemPolicy;
  write: WritePolicy;
  commands: { rules: CommandPolicyRule[]; interpretersRequireAsk: boolean };
  network: NetworkPolicy;
  tools: ToolPolicy;
  sandbox: SandboxPolicy;
  delegation: { enabled: boolean; maxLiveAgents: number; maxSpawnsPerTask: number; gateRatio: number; gateCapTokens: number };
  budget: { maxUsdPerTask: number; maxUsdPerDay: number; maxUsdPerProject: number; /** Task TOKEN budget (unit: tokens); undefined = unbounded by tokens. */ maxTokensPerTask?: number };
  /** sha256 of the canonical resolved policy; written to every audit row. */
  policySha256: string;
  /** Layers that were ignored because they tried to widen the policy. */
  warnings: string[];
}

export interface PolicyRequest {
  toolName: string;
  actionKind: "read" | "write" | "exec" | "network" | "delegate" | "handoff";
  paths?: string[];
  command?: string;
  argv?: string[];
  domain?: string;
  mode: "plan" | "exec";
  agentKind: "main" | "branch_readonly" | "branch_write" | "reviewer" | "stage_b";
}

export interface PolicyVerdict {
  decision: PolicyDecision;
  reason: string;
  matchedRule?: string;
  /** When true the operation is dangerous: only allow-once may be offered. */
  dangerous: boolean;
}
