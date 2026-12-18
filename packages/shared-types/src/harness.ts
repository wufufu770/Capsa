import type { EgressClass, TrustClass } from "./unions.js";

export const USAGE_REPORTING = ["exact", "provider_reported", "estimated", "unknown"] as const;
export type UsageReporting = (typeof USAGE_REPORTING)[number];

export const PROMPT_CACHE_MODES = ["none", "automatic", "explicit_breakpoints"] as const;
export type PromptCacheMode = (typeof PROMPT_CACHE_MODES)[number];

export const PERMISSION_ENFORCEMENT = ["enforced", "best_effort", "none"] as const;
export type PermissionEnforcement = (typeof PERMISSION_ENFORCEMENT)[number];

/**
 * Capability block from §8.3.
 * Field names match the YAML contract so a later parser can fill this object directly.
 */
export interface HarnessCapabilities {
  readonly streaming: boolean;
  readonly session_resume: boolean;
  readonly native_fork: boolean;
  readonly native_compaction: boolean;
  readonly usage_reporting: UsageReporting;
  readonly prompt_cache: PromptCacheMode;
  readonly permission_events: boolean;
  readonly permission_enforcement: PermissionEnforcement;
  readonly external_sandbox: "supported" | "unsupported";
  readonly network_control: "external_only" | "none";
  readonly file_change_events: boolean;
  readonly cancel_guarantee: "graceful_then_kill";
  /** Lattice class. Provider labels such as `vendor_cloud:<id>` are parsed before storage. */
  readonly egress_class: EgressClass;
}

export interface StartRequest {
  readonly taskId: string;
  readonly workspaceRoot: string;
  readonly instruction: string;
}

export interface RunHandle {
  readonly runId: string;
  readonly adapterId: string;
}

export interface AgentInput {
  readonly text: string;
  readonly trustClass: TrustClass;
}

export interface AgentEvent {
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export interface SessionRef {
  readonly adapterId: string;
  readonly sessionId: string;
}

export interface ResumeRequest {
  readonly session: SessionRef;
}

export interface ForkRequest {
  readonly session: SessionRef;
  readonly instruction: string;
}

export interface UsageReport {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly source: UsageReporting;
}

/**
 * Minimum adapter surface from §8.2.
 * 外部 Harness Adapter implementations are a V0.3 deliverable. Phase 0 freezes the type only.
 */
export interface HarnessAdapter {
  readonly id: string;
  readonly capabilities: HarnessCapabilities;
  start(request: StartRequest): Promise<RunHandle>;
  send(handle: RunHandle, input: AgentInput): Promise<void>;
  stream(handle: RunHandle): AsyncIterable<AgentEvent>;
  cancel(handle: RunHandle): Promise<void>;
  resume?(ref: SessionRef, request?: ResumeRequest): Promise<RunHandle>;
  fork?(ref: SessionRef, request: ForkRequest): Promise<RunHandle>;
  getUsage?(handle: RunHandle): Promise<UsageReport>;
  close(handle: RunHandle): Promise<void>;
}
