import { createHash } from "node:crypto";
import { AUDIT_GENESIS, appendChainHead, auditRowHash } from "@capsa/security-kernel";
import {
  assertTaintFitsEgress,
  CapsaError,
  type EgressClass,
  egressCeiling,
  frameBlock,
  inheritContextTaint,
  type ModelCompletionRequest,
  type ModelGateway,
  type ModelResponse,
  type ModelToolCall,
  type ModelUsage,
  maxTaint,
  TAINT_RANK,
  type TaintedMessage,
  type TaintLevel,
} from "@capsa/shared-types";
import {
  addTaskCost,
  getTask,
  insertAudit,
  insertMessage,
  insertProvenanceEdge,
  latestAudit,
  nextMessageSeq,
  type StateStore,
  sumCostSince,
} from "@capsa/state-store";
import type { ModelProvider, ProviderEvent } from "./providers.js";
import { ProviderRequestError } from "./providers.js";
import { redactSecrets } from "./redact.js";

export class BudgetExhaustedError extends CapsaError {
  readonly scope: string;

  constructor(scope: string) {
    super("BUDGET_EXHAUSTED", `Budget exhausted at ${scope}.`);
    this.scope = scope;
  }
}

export interface BudgetLimits {
  readonly dailyUsd: number;
  readonly projectUsd: number;
  readonly taskUsd: number;
}

export interface ModelGatewayOptions {
  readonly store: StateStore;
  readonly provider: ModelProvider;
  readonly policySha256: string;
  readonly auditChainPath: string;
  readonly limits: BudgetLimits;
  readonly maxStreamTokens?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly onBudgetWarning?: (input: { scope: string; spentUsd: number; limitUsd: number }) => void;
}

const EMPTY_USAGE: ModelUsage = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  retryTokens: 0,
  costUsd: 0,
};

const EGRESS_RANK: Readonly<Record<EgressClass, number>> = {
  public_cloud: 0,
  private_enterprise: 1,
  local: 2,
};

export class SqliteModelGateway implements ModelGateway {
  constructor(private readonly options: ModelGatewayOptions) {}

  async complete(req: ModelCompletionRequest): Promise<ModelResponse> {
    const egressClass = stricterEgress(req.egressClass, this.options.provider.egressClass);
    const inherited = inheritContextTaint(
      req.messages.map((message) => ({
        id: message.messageId,
        taintLevel: message.taintLevel,
        taintSources: message.taintSources,
      })),
    );
    const maxTaintInContext = maxTaint([req.maxTaintInContext, inherited.taintLevel]);
    const hasImage = req.messages.some((message) => message.channelKind === "image");
    if (hasImage && this.options.provider.supportsVision !== true) {
      await this.audit(req.taskId, req.agentId, "model.vision_unsupported", {
        provider: req.providerId,
        model: req.modelId,
      });
      throw new CapsaError(
        "VISION_UNSUPPORTED",
        `Provider ${req.providerId} does not accept image inputs. Capsa will not drop the L3 image silently.`,
      );
    }
    try {
      assertTaintFitsEgress({ taintLevel: maxTaintInContext, egressClass });
    } catch (error) {
      await this.audit(req.taskId, req.agentId, "model.taint_blocked", {
        taintLevel: maxTaintInContext,
        egressClass,
        ceiling: egressCeiling(egressClass),
      });
      throw error;
    }
    await this.assertBudget(req.taskId, req.agentId);
    const redacted = req.messages.map((message) => ({
      role: message.role,
      content: frameBlock({
        id: message.messageId,
        trustClass: message.trustClass,
        origin: message.trustClass === "L3" ? "untrusted" : "session",
        kind: message.channelKind ?? defaultChannelKind(message),
        text: redactSecrets(message.contentText ?? "").text,
      }),
    }));
    const idempotencyKey = createHash("sha256")
      .update(`${req.taskId}:${req.agentId}:${req.role}:${req.messages.length}`)
      .digest("hex");
    const attempt = await this.withRetry(req, redacted, idempotencyKey);
    const responseTaint = inheritContextTaint([
      ...req.messages.map((message) => ({
        id: message.messageId,
        taintLevel: message.taintLevel,
        taintSources: message.taintSources,
      })),
      { id: "model-output", taintLevel: maxTaintInContext, taintSources: inherited.taintSources },
    ]);
    const message: TaintedMessage = {
      messageId: `msg_${idempotencyKey.slice(0, 12)}_${Date.now()}`,
      role: "assistant",
      trustClass: "L2",
      contentText: attempt.text,
      taintLevel: responseTaint.taintLevel,
      taintSources: responseTaint.taintSources,
    };
    const usage: ModelUsage = { ...attempt.usage, retryTokens: attempt.retryTokens };
    const now = new Date().toISOString();
    await this.options.store
      .immediate((db) => {
        const seq = nextMessageSeq(db, req.taskId, req.agentId);
        insertMessage(db, {
          messageId: message.messageId,
          taskId: req.taskId,
          agentId: req.agentId,
          seq,
          role: "assistant",
          trustClass: "L2",
          taintLevel: message.taintLevel,
          taintSources: message.taintSources,
          contentText: message.contentText,
          providerId: req.providerId,
          modelId: req.modelId,
          egressClass,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens,
          cachedTokens: usage.cachedTokens,
          retryTokens: usage.retryTokens,
          costUsd: usage.costUsd,
          now,
        });
        for (const source of req.messages) {
          insertProvenanceEdge(db, {
            taskId: req.taskId,
            srcType: "message",
            srcId: source.messageId,
            dstType: "message",
            dstId: message.messageId,
            relation: "derived_from",
            propagatedTaint: message.taintLevel,
            now,
          });
          if (source.contentArtifactId) {
            insertProvenanceEdge(db, {
              taskId: req.taskId,
              srcType: "artifact",
              srcId: source.contentArtifactId,
              dstType: "message",
              dstId: message.messageId,
              relation: "read_into",
              propagatedTaint: message.taintLevel,
              now,
            });
          }
        }
        addTaskCost(db, req.taskId, usage.costUsd, now);
        const audit = appendModelAudit(
          db,
          this.options.policySha256,
          req.taskId,
          req.agentId,
          "model.completed",
          {
            provider: req.providerId,
            model: req.modelId,
            egressClass,
            taintLevel: message.taintLevel,
            stopReason: attempt.stopReason,
          },
          now,
        );
        return audit;
      })
      .then((audit) => {
        appendChainHead(this.options.auditChainPath, audit.auditSeq, audit.rowHash, now);
      });
    const response: ModelResponse = {
      message,
      usage,
      stopReason: attempt.stopReason,
      ...(attempt.toolCalls.length > 0 ? { toolCalls: attempt.toolCalls } : {}),
    };
    return response;
  }

  private async assertBudget(taskId: string, agentId: string): Promise<void> {
    const spent = await this.spent(taskId);
    const limits = this.options.limits;
    const checks: { scope: string; spent: number; limit: number }[] = [
      { scope: "daily", spent: spent.daily, limit: limits.dailyUsd },
      { scope: "project", spent: spent.project, limit: limits.projectUsd },
      { scope: "task", spent: spent.task, limit: limits.taskUsd },
    ];
    for (const check of checks) {
      if (check.limit <= 0) continue;
      if (check.spent >= check.limit * 0.8 && check.spent < check.limit) {
        this.options.onBudgetWarning?.({
          scope: check.scope,
          spentUsd: check.spent,
          limitUsd: check.limit,
        });
      }
      if (check.spent >= check.limit) {
        await this.audit(taskId, agentId, "model.budget_exhausted", check);
        throw new BudgetExhaustedError(check.scope);
      }
    }
  }

  private async spent(taskId: string): Promise<{ daily: number; project: number; task: number }> {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    return this.options.store.immediate((db) => {
      const task = getTask(db, taskId);
      return {
        daily: sumCostSince(db, start.toISOString()),
        project: sumCostSince(db, null),
        task: task?.total_cost_usd ?? 0,
      };
    });
  }

  private async withRetry(
    req: ModelCompletionRequest,
    messages: readonly { role: string; content: string }[],
    idempotencyKey: string,
  ): Promise<{
    text: string;
    toolCalls: ModelToolCall[];
    usage: ModelUsage;
    retryTokens: number;
    stopReason: NonNullable<ModelResponse["stopReason"]>;
  }> {
    const sleep = this.options.sleep ?? delay;
    const random = this.options.random ?? Math.random;
    let retries = 0;
    let retryTokens = 0;
    let disconnected = false;
    while (true) {
      try {
        const streamed = await this.readStream(req, messages, idempotencyKey);
        return { ...streamed, retryTokens };
      } catch (error) {
        const retryable = error instanceof ProviderRequestError && error.retryable;
        const emptyDisconnect =
          error instanceof ProviderRequestError && error.message.includes("disconnected");
        if (emptyDisconnect && !disconnected) {
          disconnected = true;
          retries += 1;
          continue;
        }
        if (retryable && retries < 3) {
          const wait = error instanceof ProviderRequestError ? error.retryAfterMs : undefined;
          const backoff = Math.min(wait ?? 250 * 2 ** retries, 30_000) * (0.5 + random() * 0.5);
          retryTokens += 1;
          retries += 1;
          await sleep(backoff);
          continue;
        }
        if (error instanceof ProviderRequestError && !error.retryable) {
          await this.audit(req.taskId, req.agentId, "model.provider_error", {
            status: error.status,
            message: error.message,
          });
        }
        throw error;
      }
    }
  }

  private async readStream(
    req: ModelCompletionRequest,
    messages: readonly { role: string; content: string }[],
    idempotencyKey: string,
  ): Promise<{
    text: string;
    toolCalls: ModelToolCall[];
    usage: ModelUsage;
    stopReason: NonNullable<ModelResponse["stopReason"]>;
  }> {
    const maxTokens = this.options.maxStreamTokens ?? 8192;
    let text = "";
    const toolCalls: ModelToolCall[] = [];
    let usage = { ...EMPTY_USAGE };
    let stopReason: NonNullable<ModelResponse["stopReason"]> = "end_turn";
    try {
      for await (const event of this.options.provider.stream({
        model: req.modelId,
        messages,
        signal: req.signal,
        idempotencyKey,
      })) {
        if (req.signal.aborted) {
          stopReason = "interrupted";
          break;
        }
        applyEvent(event, {
          append(next) {
            text += next;
          },
          tool(call) {
            toolCalls.push(call);
          },
          usage(next) {
            usage = next;
          },
        });
        if (estimateTokens(text) > maxTokens) {
          stopReason = "length";
          break;
        }
      }
    } catch (error) {
      if (text.length > 0 || toolCalls.length > 0) {
        return { text, toolCalls, usage, stopReason: "interrupted" };
      }
      throw error;
    }
    if (toolCalls.length > 0 && stopReason === "end_turn") stopReason = "tool_use";
    if (usage.outputTokens === 0) usage = { ...usage, outputTokens: estimateTokens(text) };
    return { text, toolCalls, usage, stopReason };
  }

  private async audit(
    taskId: string,
    agentId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const now = new Date().toISOString();
    const audit = await this.options.store.immediate((db) =>
      appendModelAudit(db, this.options.policySha256, taskId, agentId, eventType, payload, now),
    );
    appendChainHead(this.options.auditChainPath, audit.auditSeq, audit.rowHash, now);
  }
}

function defaultChannelKind(message: TaintedMessage): string {
  if (message.role === "system") return "system";
  if (message.trustClass === "F") return "observation";
  if (message.role === "tool" || message.trustClass === "L3") return "data";
  if (message.trustClass === "D") return "decision";
  if (message.trustClass === "L2") return "instruction";
  return "instruction";
}

function stricterEgress(left: EgressClass, right: EgressClass): EgressClass {
  return EGRESS_RANK[left] <= EGRESS_RANK[right] ? left : right;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function applyEvent(
  event: ProviderEvent,
  sink: {
    append: (text: string) => void;
    tool: (call: ModelToolCall) => void;
    usage: (usage: ModelUsage) => void;
  },
): void {
  if (event.type === "text") sink.append(event.text);
  else if (event.type === "tool_call") sink.tool(event.call);
  else if (event.type === "usage") sink.usage(event.usage);
  else if (event.type === "error") {
    throw new ProviderRequestError(event.status, event.message, event.retryAfterMs);
  }
}

function appendModelAudit(
  db: Parameters<typeof latestAudit>[0],
  policySha256: string,
  taskId: string,
  agentId: string,
  eventType: string,
  payload: Record<string, unknown>,
  now: string,
): { auditSeq: number; rowHash: string } {
  const previous = latestAudit(db);
  const prevHash = previous?.row_hash ?? AUDIT_GENESIS;
  const auditSeq = (previous?.audit_seq ?? 0) + 1;
  const payloadJson = JSON.stringify(payload);
  const rowHash = auditRowHash({
    auditSeq,
    taskId,
    agentId,
    eventType,
    policySha256,
    payloadJson,
    prevHash,
    createdAt: now,
  });
  const inserted = insertAudit(db, {
    taskId,
    agentId,
    eventType,
    policySha256,
    payloadJson,
    prevHash,
    rowHash,
    now,
  });
  if (inserted !== auditSeq) {
    throw new CapsaError("AUDIT_CHAIN", `audit sequence ${inserted} did not match ${auditSeq}.`);
  }
  return { auditSeq, rowHash };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function taintRank(level: TaintLevel): number {
  return TAINT_RANK[level];
}
