export const TRUST_CLASSES = ["L0", "D", "L2", "F", "L3"] as const;
export type TrustClass = (typeof TRUST_CLASSES)[number];

export const TAINT_LEVELS = ["none", "internal", "restricted"] as const;
export type TaintLevel = (typeof TAINT_LEVELS)[number];

/** Three-level egress lattice persisted by SQLite. See `parseProviderEgressLabel`. */
export const EGRESS_CLASSES = ["local", "private_enterprise", "public_cloud"] as const;
export type EgressClass = (typeof EGRESS_CLASSES)[number];

export const IDEMPOTENCY_CLASSES = [
  "pure_read",
  "locally_idempotent",
  "externally_idempotent",
  "non_idempotent",
] as const;
export type IdempotencyClass = (typeof IDEMPOTENCY_CLASSES)[number];

export const SECURITY_BADGES = ["Native Secure", "External Isolated", "Limited"] as const;
export type SecurityBadge = (typeof SECURITY_BADGES)[number];

export const TASK_STATUSES = [
  "created",
  "running",
  "awaiting_approval",
  "paused",
  "completed",
  "cancelled",
  "failed",
  "quarantined",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_ACTORS = ["runtime", "user", "policy"] as const;
export type TaskActor = (typeof TASK_ACTORS)[number];

export const EXECUTION_MODES = ["plan", "exec"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const AGENT_ROLES = ["main", "branch", "stage_b", "compaction"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const SANDBOX_LEVELS = ["strong", "limited", "degraded", "none"] as const;
export type SandboxLevel = (typeof SANDBOX_LEVELS)[number];

export const PLATFORMS = ["linux", "macos", "windows"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const TOOL_CALL_STATUSES = [
  "pending_exec",
  "completed",
  "failed",
  "denied",
  "unknown_outcome",
] as const;
export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];

export const POLICY_DECISIONS = ["ALLOW", "ASK", "DENY"] as const;
export type PolicyDecision = (typeof POLICY_DECISIONS)[number];

export const LEDGER_KINDS = ["constraint", "decision", "observation", "assertion"] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export const LEDGER_STATUSES = ["active", "needs_reverify", "superseded", "revoked"] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

export const PROVENANCE_NODE_TYPES = ["artifact", "message", "tool_call", "ledger_item"] as const;
export type ProvenanceNodeType = (typeof PROVENANCE_NODE_TYPES)[number];

export const PROVENANCE_RELATIONS = [
  "read_into",
  "derived_from",
  "summarized_into",
  "verified_by",
] as const;
export type ProvenanceRelation = (typeof PROVENANCE_RELATIONS)[number];

export const ARTIFACT_KINDS = [
  "file_snapshot",
  "subset_snapshot",
  "tool_output",
  "diff",
  "plan",
  "image",
  "user_paste",
  "project_doc",
  "handoff_raw",
  "other",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const MESSAGE_ROLES = ["system", "user", "assistant", "tool"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export const GRANT_DECISIONS = ["allow_once", "allow_ttl", "deny", "deny_with_reason"] as const;
export type GrantDecision = (typeof GRANT_DECISIONS)[number];

export const RECOVERY_ACTIONS = [
  "auto_retry",
  "verify_local_post_state",
  "retry_with_remote_idempotency_key",
  "require_human_decision",
] as const;
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTaskActor(value: string): value is TaskActor {
  return (TASK_ACTORS as readonly string[]).includes(value);
}

export function isTaintLevel(value: string): value is TaintLevel {
  return (TAINT_LEVELS as readonly string[]).includes(value);
}

export function isEgressClass(value: string): value is EgressClass {
  return (EGRESS_CLASSES as readonly string[]).includes(value);
}

export function isIdempotencyClass(value: string): value is IdempotencyClass {
  return (IDEMPOTENCY_CLASSES as readonly string[]).includes(value);
}
