import type { TaintMetadata } from "./taint.js";
import type { TaskStateMachine } from "./task-state-machine.js";
import type {
  AgentRole,
  ArtifactKind,
  EgressClass,
  ExecutionMode,
  IdempotencyClass,
  MessageRole,
  Platform,
  PolicyDecision,
  ProvenanceNodeType,
  ProvenanceRelation,
  RecoveryAction,
  SandboxLevel,
  SecurityBadge,
  TaintLevel,
  TaskActor,
  TaskStatus,
  ToolCallStatus,
  TrustClass,
} from "./unions.js";

export type { TaskStateMachine };

export interface ProvenanceEdge {
  readonly srcType: ProvenanceNodeType;
  readonly srcId: string;
  readonly dstType: ProvenanceNodeType;
  readonly dstId: string;
  readonly relation: ProvenanceRelation;
  readonly propagatedTaint: TaintLevel;
}

export interface ToolExecContext {
  readonly taskId: string;
  readonly agentId: string;
  readonly callSeq: number;
  readonly workspaceRoot: string;
  readonly mode: ExecutionMode;
  readonly signal: AbortSignal;
  readonly taint: TaintMetadata;
  readonly idempotencyKey: string;
}

export interface ToolDefinition<TArgs = Record<string, unknown>, TOut = unknown> {
  readonly name: string;
  readonly description: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly idempotencyClass: IdempotencyClass;
  readonly requiresWriteLock: boolean;
  readonly allowedInPlanMode: boolean;
  readonly allowedInReadonlyBranch: boolean;
  /** Required for `locally_idempotent` tools when crash recovery checks the workspace. */
  verifyLocalPostState?: (args: TArgs, workspaceRoot: string) => Promise<boolean>;
  execute(ctx: ToolExecContext, args: TArgs): Promise<TOut>;
}

export interface ToolInvokeRequest {
  readonly taskId: string;
  readonly agentId: string;
  readonly callSeq: number;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly mode: ExecutionMode;
  readonly signal: AbortSignal;
}

export interface ToolCallOutcome {
  readonly callId: string;
  readonly status: ToolCallStatus;
  readonly idempotencyKey: string;
  readonly idempotencyClass: IdempotencyClass;
  readonly taintLevel: TaintLevel;
  readonly denyReason?: string;
  readonly resultArtifactId?: string;
  readonly outputText?: string;
}

export interface PendingRecoveryPlan {
  readonly callId: string;
  readonly idempotencyKey: string;
  readonly idempotencyClass: IdempotencyClass;
  readonly action: RecoveryAction;
  readonly requiresHuman: boolean;
}

export interface ToolGateway {
  invoke(req: ToolInvokeRequest): Promise<ToolCallOutcome>;
  /** `capsa resume` classifies each `pending_exec` row with the four-class contract. */
  recoverPendingExecutions(taskId: string): Promise<PendingRecoveryPlan[]>;
}

export interface TaintedMessage {
  readonly messageId: string;
  readonly role: MessageRole;
  readonly trustClass: TrustClass;
  readonly contentText: string | null;
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
  readonly contentArtifactId?: string;
  /**
   * Ledger or channel kind supplied by the runtime.
   * It cannot raise `trustClass`. Missing kinds stay data or memos.
   */
  readonly channelKind?: string;
}

export interface ModelUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cachedTokens: number;
  readonly retryTokens: number;
  readonly costUsd: number;
}

export interface ModelCompletionRequest {
  readonly taskId: string;
  readonly agentId: string;
  readonly role: AgentRole;
  readonly providerId: string;
  readonly modelId: string;
  readonly egressClass: EgressClass;
  readonly messages: readonly TaintedMessage[];
  readonly maxTaintInContext: TaintLevel;
  readonly taintSources: readonly string[];
  readonly signal: AbortSignal;
}

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface ModelResponse {
  readonly message: TaintedMessage;
  readonly usage: ModelUsage;
  readonly toolCalls?: readonly ModelToolCall[];
  readonly stopReason?: "end_turn" | "tool_use" | "length" | "interrupted";
}

export interface ModelGateway {
  /**
   * Throws `TaintBlockedError` when `maxTaintInContext` is above the egress ceiling.
   * Phase 0 provides the check. It does not call a provider.
   */
  complete(req: ModelCompletionRequest): Promise<ModelResponse>;
}

export interface SandboxCapabilities {
  readonly level: SandboxLevel;
  readonly badge: SecurityBadge;
  readonly platform: Platform;
  readonly missing: string[];
}

export interface SandboxSpec {
  readonly taskId: string;
  readonly agentId: string;
  readonly workspaceRoot: string;
  readonly mode: ExecutionMode;
  readonly readOnly: boolean;
  readonly maxOutputBytes: number;
  /** Default deny. `allow` shares the host network namespace. */
  readonly network?: "deny" | "allow";
  /** Paths hidden from the mount when the provider is not local. */
  readonly restrictedPaths?: readonly string[];
}

export interface SandboxHandle {
  readonly handleId: string;
  readonly level: SandboxLevel;
  readonly badge: SecurityBadge;
}

export interface ExecRequest {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly stdin?: Uint8Array;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ExecResult {
  readonly exitCode: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

export interface QuoteVerifyItem {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote?: string;
}

export interface QuoteVerifyRequest {
  readonly snapshotId: string;
  readonly items: readonly QuoteVerifyItem[];
}

export type QuoteVerifyStatus = "matched" | "refuted" | "unverifiable" | "invalid_ref";

export interface QuoteVerifyResult {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly status: QuoteVerifyStatus;
  /**
   * Exact snapshot bytes for a matched range.
   * Omitted for refuted, invalid, and redacted rows so a miss is not a 1-bit oracle.
   */
  readonly linesText?: string;
}

export interface SandboxBackend {
  capabilities(): Promise<SandboxCapabilities>;
  prepare(spec: SandboxSpec): Promise<SandboxHandle>;
  execute(handle: SandboxHandle, request: ExecRequest): Promise<ExecResult>;
  verifyFullLineQuote(req: QuoteVerifyRequest): Promise<QuoteVerifyResult[]>;
  terminate(handle: SandboxHandle): Promise<void>;
  cleanup(handle: SandboxHandle): Promise<void>;
}

export interface TaskTransition {
  readonly from: TaskStatus;
  readonly to: TaskStatus;
  readonly actor: TaskActor;
  readonly reason: string;
}

export interface ArtifactRecord {
  readonly artifactId: string;
  readonly taskId: string;
  readonly kind: ArtifactKind;
  readonly sha256: string;
  readonly byteSize: number;
  readonly trustClass: TrustClass;
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
}

export interface PolicyVerdict {
  readonly decision: PolicyDecision;
  readonly reason: string;
}
