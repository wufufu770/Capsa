import type { EgressClass, IdempotencyClass, TaintLevel, TrustClass } from "./trust.ts";
import type { MessageContentPart, ModelCapabilities } from "./images.ts";

/** A message carrying trust and taint metadata through the Model Gateway. */
export interface TaintedMessage {
  role: "system" | "user" | "assistant" | "tool";
  trustClass: TrustClass;
  taintLevel: TaintLevel;
  taintSources: string[];
  /** Inline text content (already redacted; never raw image base64). */
  content: string;
  /** Optional structured multimodal content parts (text + CAS image references). */
  parts?: MessageContentPart[];
  /** Optional tool call/result correlation. */
  toolCallId?: string;
  toolName?: string;
  /** Structured tool calls initiated by an assistant turn (restored on resume). */
  toolCalls?: ModelToolCall[];
  /** Provider-side reasoning blocks (stripped on compaction). */
  reasoning?: string;
  /** True when a streamed assistant response was interrupted before completion. */
  incomplete?: boolean;
  /**
   * Origin marker for runtime-injected user messages (e.g. "steering" for live
   * guidance queued with Esc). Metadata only: never changes role/trust and is
   * not sent to providers as a separate field.
   */
  source?: MessageSource;
}

export type MessageSource = "steering";

/** Reserved taint_sources_json entry used to persist `source` without a schema migration. */
export const STEERING_SOURCE_TAG = "source:steering";

/** One queued steering input, drained in FIFO order at a safe message boundary. */
export interface SteeringInput {
  text: string;
  source: "steering";
  /** Monotonic sequence assigned when the user queued it (ordering/diagnostics). */
  seq?: number;
}

/** Lifecycle of one steering input as observed by the TUI. */
export type SteeringState = "typed" | "queued" | "waiting_boundary" | "injected" | "cancelled";

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  /** True only when the provider explicitly returned a cached_tokens / cache_read_input_tokens usage field. */
  cachedTokensMeasured?: boolean;
  retryTokens: number;
  costUsd: number;
  /** True when token counts were estimated locally rather than reported by the provider. */
  estimated?: boolean;
}

export interface ModelToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ModelResponse {
  text: string;
  reasoning?: string;
  toolCalls: ModelToolCall[];
  usage: ModelUsage;
  finishReason: "stop" | "tool_calls" | "length" | "error";
  providerId: string;
  modelId: string;
  egressClass: EgressClass;
}

export interface ModelCompleteRequest {
  taskId: string;
  agentId: string;
  role: "main" | "branch" | "stage_b" | "compaction";
  providerId: string;
  modelId: string;
  egressClass: EgressClass;
  messages: TaintedMessage[];
  maxTaintInContext: TaintLevel;
  taintSources: string[];
  systemPrompt: string;
  tools: ToolSpec[];
  maxOutputTokens?: number;
  temperature?: number;
  seed?: number;
  signal?: AbortSignal;
}

/** Minimal tool description handed to a model provider. */
export interface ToolSpec {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
}

export interface ProviderCallContext {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ProviderStreamChunk {
  deltaText?: string;
  deltaReasoning?: string;
  toolCallDelta?: { index: number; id?: string; name?: string; argsText?: string };
  usage?: Partial<ModelUsage>;
  finishReason?: ModelResponse["finishReason"];
  done?: boolean;
}

/** A model provider: streams completions, never bypassed (Model Gateway only). */
export interface ModelProvider {
  readonly id: string;
  readonly egressClass: EgressClass;
  complete(req: ModelCompleteRequest, ctx?: ProviderCallContext): Promise<ModelResponse>;
  stream?(req: ModelCompleteRequest, ctx?: ProviderCallContext): AsyncIterable<ProviderStreamChunk>;
}

/** Wire protocol family used by a provider entry (custom providers pick one). */
export type ProviderApi = "openai" | "anthropic" | "mock" | "ollama";

/** A provider definition from `models.yaml` (`providers:` section). */
export interface ProviderEntry {
  id: string;
  api?: ProviderApi;
  baseUrl?: string;
  /** Environment variable that holds the API key (e.g. `MY_PROVIDER_API_KEY`). */
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  egressClass?: EgressClass;
  /** Set false for local models that do not support native tool_calls / tool_use protocol. Default true. */
  nativeToolProtocol?: boolean;
}

export interface ModelEntry {
  id: string;
  provider: string;
  egressClass: EgressClass;
  contextLimit: number;
  qualityWindow?: number;
  supportsReasoning: boolean;
  supportsPromptCache: "none" | "automatic" | "explicit_breakpoints";
  pricingPer1mUsd: { input: number; cachedInput: number; output: number };
  supportsVision?: boolean;
  /** Explicit model capability flags (textInput, imageInput, streaming, toolCalling). */
  capabilities?: Partial<ModelCapabilities>;
  /** Optional per-model overrides (take precedence over the provider entry). */
  api?: ProviderApi;
  baseUrl?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Set false for local models that do not support native tool_calls / tool_use protocol. Default true. */
  nativeToolProtocol?: boolean;
}

export interface ModelRouting {
  main: string;
  branch: string;
  stageB: string;
  compaction: string;
}

export interface ModelRegistryFile {
  models: ModelEntry[];
  routing: ModelRouting;
  /** User-defined providers (custom OpenAI/Anthropic-compatible endpoints). */
  providers?: ProviderEntry[];
}

export interface ToolExecContext {
  taskId: string;
  agentId: string;
  callId: string;
  callSeq: number;
  workspaceRoot: string;
  mode: "plan" | "exec";
  /** Absolute paths a read-only branch is allowed to see. */
  readSet?: string[];
  signal: AbortSignal;
  /** Injected by the runtime; tools never see raw secrets. */
  emit?: (event: RuntimeEvent) => void;
}

/** Where a tool came from (drives default policy treatment). */
export type ToolSource = "builtin" | "user" | "extension" | "mcp";

export interface ToolDefinition<TArgs = Record<string, unknown>, TOut = unknown> {
  readonly name: string;
  readonly description: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly idempotencyClass: IdempotencyClass;
  readonly requiresWriteLock: boolean;
  readonly allowedInPlanMode: boolean;
  readonly allowedInReadonlyBranch: boolean;
  /**
   * Whether a running invocation can be stopped through `ctx.signal` (AbortSignal).
   * Missing/false means the tool is not cancellable: a cancel request is reported
   * and the tool is awaited until it returns naturally.
   */
  readonly cancellable?: boolean;
  /** Origin of the tool; user/extension tools are user-authoritative, MCP is untrusted. */
  readonly source?: ToolSource;
  /** locally_idempotent tools must provide a local post-state check for crash recovery. */
  verifyLocalPostState?: (args: TArgs, workspaceRoot: string) => Promise<boolean>;
  /** Optional preview of the workspace change, rendered in the inline approval card. */
  previewDiff?: (args: TArgs, workspaceRoot: string) => Promise<string | undefined>;
  execute(ctx: ToolExecContext, args: TArgs): Promise<TOut>;
}

export type PolicyDecision = "allow" | "ask" | "deny";

export interface ToolCallOutcome {
  callId: string;
  status: "completed" | "failed" | "denied";
  decision: PolicyDecision;
  output?: unknown;
  outputText?: string;
  artifactId?: string;
  denyReason?: string;
  durationMs: number;
  taintLevel: TaintLevel;
  /** True when the result was replayed from a previous identical call. */
  replayed?: boolean;
}

export interface PendingRecoveryPlan {
  callId: string;
  toolName: string;
  idempotencyClass: IdempotencyClass;
  action: "retry" | "verify_local" | "retry_with_key" | "manual_verify";
  args: Record<string, unknown>;
}

export interface ToolInvokeRequest {
  taskId: string;
  agentId: string;
  callSeq: number;
  toolName: string;
  args: Record<string, unknown>;
  mode: "plan" | "exec";
  signal: AbortSignal;
}

export interface ToolGateway {
  invoke(req: ToolInvokeRequest): Promise<ToolCallOutcome>;
  /** `capsa resume` uses the four idempotency classes to recover pending_exec rows. */
  recoverPendingExecutions(taskId: string): Promise<PendingRecoveryPlan[]>;
}

export interface ModelGateway {
  complete(req: ModelCompleteRequest): Promise<ModelResponse>;
  stream?(req: ModelCompleteRequest): AsyncIterable<ProviderStreamChunk>;
}

export interface SandboxCapabilities {
  level: "strong" | "limited" | "degraded" | "none";
  badge: "Native Secure" | "External Isolated" | "Limited";
  platform: "linux" | "macos" | "windows";
  missing: string[];
}

export interface SandboxSpec {
  workspaceRoot: string;
  /** Read-only mounts (subset snapshot / read_set). */
  readOnlyPaths: string[];
  /** Denied paths (restricted_paths) merged into the mount blacklist when not local. */
  denyPaths: string[];
  /** Network allowlist; empty means no network. */
  networkAllow: string[];
  /** Write-enabled paths (empty for read-only branch / plan mode). */
  writePaths: string[];
  maxOutputBytes: number;
  timeoutMs: number;
  memoryLimitMb?: number;
  pidsLimit?: number;
  env: Record<string, string>;
  /** When true the sandbox must be strictly read-only (plan mode). */
  readOnly: boolean;
}

export interface SandboxHandle {
  id: string;
  level: SandboxCapabilities["level"];
  spec: SandboxSpec;
}

export interface ExecRequest {
  argv: string[];
  cwd: string;
  stdin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Abort the child process (user cancel / run timeout). */
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  /** True when the request's AbortSignal fired and the process tree was killed. */
  aborted?: boolean;
}

export interface QuoteVerifyItem {
  path: string;
  startLine: number;
  endLine: number;
  quote?: string;
}

export type QuoteVerifyStatus = "verified" | "refuted" | "unverifiable" | "needs_reverify";

export interface QuoteVerifyResult {
  path: string;
  startLine: number;
  endLine: number;
  status: QuoteVerifyStatus;
  reason?: string;
  rangeSha256?: string;
  matchedLines?: string[];
}

export interface SandboxBackend {
  capabilities(): Promise<SandboxCapabilities>;
  prepare(spec: SandboxSpec): Promise<SandboxHandle>;
  execute(handle: SandboxHandle, request: ExecRequest): Promise<ExecResult>;
  verifyFullLineQuote(req: { snapshotId: string; items: QuoteVerifyItem[] }): Promise<QuoteVerifyResult[]>;
  terminate(handle: SandboxHandle): Promise<void>;
  cleanup(handle: SandboxHandle): Promise<void>;
}

export interface TaskStateMachine {
  readonly taskId: string;
  readonly status: import("./trust.ts").TaskStatus;
  transition(next: import("./trust.ts").TaskStatus, reason: string, actor: "runtime" | "user" | "policy"): Promise<void>;
}

// ---------------------------------------------------------------------------
// Runtime event stream (drives the terminal workbench; Control Plane events)
// ---------------------------------------------------------------------------

export interface ContextBreakdown {
  systemPrompt: number;
  toolSchemas: number;
  skillIndex: number;
  ledger: number;
  messages: number;
  images?: number;
  extra: number;
  total: number;
  /** True when image token counts in this breakdown are conservative estimates. */
  estimated?: boolean;
}

export type RuntimeEvent =
  | { type: "task_status"; taskId: string; status: import("./trust.ts").TaskStatus; reason?: string }
  | { type: "message_start"; agentId: string; role: "assistant" }
  | { type: "text_delta"; agentId: string; text: string }
  | { type: "thinking_start"; agentId: string }
  | { type: "thinking_delta"; agentId: string; text: string }
  | { type: "thinking_end"; agentId: string; durationMs: number; tokens: number }
  | { type: "tool_start"; agentId: string; callId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool_end"; agentId: string; callId: string; toolName: string; ok: boolean; durationMs: number; summary: string; outcomeStatus?: "completed" | "failed" | "cancelled" | "denied" | "skipped" }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; decision: ApprovalDecision }
  | { type: "usage"; agentId: string; usage: ModelUsage }
  | { type: "headroom"; agentId: string; used: number; window: number; band: "green" | "yellow" | "orange" | "red"; breakdown?: ContextBreakdown }
  | { type: "compaction"; agentId: string; beforeTokens: number; afterTokens: number; reinjectedTokens: number; status?: "committed" | "rejected"; reason?: string }
  | { type: "handoff"; branchId: string; handoffId: string; verdict: import("./trust.ts").HandoffVerdict; accepted: number; pending: number }
  | { type: "branch_status"; branchId: string; status: string; tokens?: number; objective?: string }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string }
  | { type: "turn_end"; agentId: string; finishReason: string }
  | { type: "task_end"; taskId: string; status: import("./trust.ts").TaskStatus; exitCode: number };

export interface ApprovalRequest {
  requestId: string;
  taskId: string;
  agentId: string;
  toolName: string;
  args: Record<string, unknown>;
  policyReason: string;
  diff?: string;
  scopePattern: string;
  /** Human-readable summary of the target (displayed in approval UI while scopePattern binds full args). */
  scopeSummary?: string;
  /** Dangerous operations hide "allow 30m". */
  allowTtl: boolean;
  taintLevel: TaintLevel;
  createdAt: string;
}

export interface ApprovalDecision {
  requestId: string;
  decision: "allow_once" | "allow_ttl" | "deny" | "deny_with_reason";
  reason?: string;
  ttlMs?: number;
}

/** Headless CLI exit codes (spec §9.4). */
export const EXIT_OK = 0;
export const EXIT_POLICY_BLOCKED = 2;
export const EXIT_BUDGET_EXHAUSTED = 3;
export const EXIT_TIMEOUT = 4;
