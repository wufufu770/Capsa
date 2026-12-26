import type {
  EgressClass,
  ModelCompleteRequest,
  ModelEntry,
  ModelGateway,
  ModelProvider,
  ModelRegistryFile,
  ModelResponse,
  ModelRouting,
  ModelUsage,
  ProviderStreamChunk,
  TaintLevel,
  TaintedMessage,
} from "@capsa/shared-types";
import { IMAGE_LIMITS, estimateImageTokens, isEgressAllowed, maxTaintOf, messageImageParts, messagesContainImages, resolveModelCapabilities } from "@capsa/shared-types";

export class EgressBlockedError extends Error {
  readonly code = "EGRESS_BLOCKED";
  readonly egress: EgressClass;
  readonly taint: TaintLevel;
  readonly sources: string[];
  constructor(egress: EgressClass, taint: TaintLevel, sources: string[]) {
    super(
      `egress blocked: context tainted '${taint}' (${sources.join(", ") || "unknown"}) cannot be sent to '${egress}' provider`,
    );
    this.name = "EgressBlockedError";
    this.egress = egress;
    this.taint = taint;
    this.sources = sources;
  }
}


export class VisionUnsupportedError extends Error {
  readonly code = "VISION_UNSUPPORTED";
  readonly providerId: string;
  readonly modelId: string;
  constructor(providerId: string, modelId: string) {
    super(
      `vision unsupported: model '${modelId}' (provider '${providerId}') does not support image input (capabilities.imageInput=false); refusing to drop images or downgrade to text`,
    );
    this.name = "VisionUnsupportedError";
    this.providerId = providerId;
    this.modelId = modelId;
  }
}

export class ImageLimitExceededError extends Error {
  readonly code = "IMAGE_LIMIT_EXCEEDED";
  constructor(message: string) {
    super(message);
    this.name = "ImageLimitExceededError";
  }
}

export class BudgetExhaustedError extends Error {
  readonly code = "BUDGET_EXHAUSTED";
  constructor(message: string) {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

export class RetryExhaustedError extends Error {
  readonly code = "RETRY_EXHAUSTED";
  readonly attempts: number;
  constructor(attempts: number, cause: string) {
    super(`model call failed after ${attempts} attempts: ${cause}`);
    this.name = "RetryExhaustedError";
    this.attempts = attempts;
  }
}

export interface BudgetGuard {
  /** Throws BudgetExhaustedError when the task/day/project limit is hit. */
  check(estimatedUsd: number): void | Promise<void>;
  record(usage: ModelUsage): void | Promise<void>;
}

export interface ModelRequestAuditSummary {
  taskId: string;
  agentId: string;
  role: string;
  providerId: string;
  modelId: string;
  egressClass: EgressClass;
  imageCount: number;
  messageCount: number;
  ok: boolean;
  usage?: ModelUsage;
  error?: string;
}

export interface ModelGatewayDeps {
  providers: Map<string, ModelProvider>;
  registry: ModelRegistryFile;
  budget?: BudgetGuard;
  maxRetries?: number;
  baseBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; error: string }) => void;
  /** Optional redaction filter applied to streamed output deltas so streaming never bypasses redaction. */
  redact?: (text: string) => string;
  imageLimits?: { maxImagesPerRequest?: number; maxTotalImageBytes?: number; maxDimension?: number };
  onRequestAudit?: (summary: ModelRequestAuditSummary) => void;
}

/** Default price for a provider/model when the registry has no entry. */
const DEFAULT_PRICING = { input: 3, cachedInput: 0.3, output: 15 };

export function estimateCostUsd(entry: ModelEntry | undefined, inputTokens: number, outputTokens: number): number {
  const p = entry?.pricingPer1mUsd ?? DEFAULT_PRICING;
  return (inputTokens / 1e6) * p.input + (outputTokens / 1e6) * p.output;
}

/**
 * Model Gateway (spec §7.6 / ADR-005).
 *
 * The ONLY path from Capsa to any model API. Responsibilities:
 *  1. Egress gate: taint vs provider egress class is enforced here and nowhere else.
 *  2. Budget accounting (task/day/project).
 *  3. Retry with backoff; retry tokens are metered separately from billable output.
 *  4. Usage metering per agent.
 */
export class DefaultModelGateway implements ModelGateway {
  private readonly providers: Map<string, ModelProvider>;
  private readonly registry: ModelRegistryFile;
  private readonly budget?: BudgetGuard;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onRetry?: (info: { attempt: number; delayMs: number; error: string }) => void;
  private readonly redact?: (text: string) => string;
  private readonly maxImagesPerRequest: number;
  private readonly maxTotalImageBytes: number;
  private readonly maxImageDimension: number;
  private readonly onRequestAudit?: (summary: ModelRequestAuditSummary) => void;
  readonly calls: { egress: EgressClass; taint: TaintLevel; ok: boolean }[] = [];

  constructor(deps: ModelGatewayDeps) {
    this.providers = deps.providers;
    this.registry = deps.registry;
    this.budget = deps.budget;
    this.maxRetries = deps.maxRetries ?? 3;
    this.baseBackoffMs = deps.baseBackoffMs ?? 250;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.onRetry = deps.onRetry;
    this.redact = deps.redact;
    this.maxImagesPerRequest = deps.imageLimits?.maxImagesPerRequest ?? IMAGE_LIMITS.defaultMaxImagesPerRequest;
    this.maxTotalImageBytes = deps.imageLimits?.maxTotalImageBytes ?? IMAGE_LIMITS.defaultMaxTotalImageBytes;
    this.maxImageDimension = deps.imageLimits?.maxDimension ?? IMAGE_LIMITS.defaultMaxDimension;
    this.onRequestAudit = deps.onRequestAudit;
  }

  private countRequestImages(req: ModelCompleteRequest): number {
    let n = 0;
    for (const m of req.messages) n += messageImageParts(m).length;
    return n;
  }

  modelEntry(modelId: string): ModelEntry | undefined {
    return this.registry.models.find((m) => m.id === modelId);
  }

  routing(): ModelRouting {
    return this.registry.routing;
  }

  /** Context taint is the max over messages, computed here (never trusted from the caller). */
  computeContextTaint(messages: TaintedMessage[]): { taint: TaintLevel; sources: string[] } {
    const taint = maxTaintOf(messages.map((m) => m.taintLevel));
    const sources = [...new Set(messages.filter((m) => m.taintLevel !== "none").flatMap((m) => m.taintSources))];
    return { taint, sources };
  }


  /** Fail closed when a request contains images but the target model does not support vision or exceeds image limits. */
  private assertVisionAndImageLimits(req: ModelCompleteRequest, entry: ModelEntry | undefined): void {
    if (!messagesContainImages(req.messages)) return;
    const caps = resolveModelCapabilities(entry);
    if (!caps.imageInput) {
      throw new VisionUnsupportedError(req.providerId, req.modelId);
    }
    let imageCount = 0;
    let totalBytes = 0;
    for (const msg of req.messages) {
      for (const part of messageImageParts(msg)) {
        imageCount++;
        if (imageCount > this.maxImagesPerRequest) {
          throw new ImageLimitExceededError(
            `request contains ${imageCount} images, exceeding limit of ${this.maxImagesPerRequest} per request`,
          );
        }
        if (part.width && part.width > this.maxImageDimension) {
          throw new ImageLimitExceededError(`image width ${part.width}px exceeds limit of ${this.maxImageDimension}px`);
        }
        if (part.height && part.height > this.maxImageDimension) {
          throw new ImageLimitExceededError(`image height ${part.height}px exceeds limit of ${this.maxImageDimension}px`);
        }
        if (part.sizeBytes) {
          totalBytes += part.sizeBytes;
          if (totalBytes > this.maxTotalImageBytes) {
            throw new ImageLimitExceededError(
              `total image payload ${totalBytes} bytes exceeds request limit of ${this.maxTotalImageBytes} bytes`,
            );
          }
        }
      }
    }
  }

  async complete(req: ModelCompleteRequest): Promise<ModelResponse> {
    const provider = this.providers.get(req.providerId);
    if (!provider) throw new Error(`unknown provider: ${req.providerId}`);

    // 1. Egress gate (fail closed).
    const { taint, sources } = this.computeContextTaint(req.messages);
    if (!isEgressAllowed(req.egressClass, taint)) {
      this.calls.push({ egress: req.egressClass, taint, ok: false });
      throw new EgressBlockedError(req.egressClass, taint, sources);
    }

    // 1b. Vision capability & image request limits (fail closed, never silent downgrade).
    const entry = this.modelEntry(req.modelId);
    this.assertVisionAndImageLimits(req, entry);

    // 2. Budget pre-check with a conservative estimate.
    const estimated = estimateCostUsd(entry, this.approxTokens(req), req.maxOutputTokens ?? 2048);
    if (this.budget) await this.budget.check(estimated);

    // 3. Retry with bounded exponential backoff.
    let lastError = "unknown";
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const response = await provider.complete(req);
        const usage: ModelUsage = { ...response.usage, retryTokens: attempt > 0 ? response.usage.inputTokens : 0 };
        if (this.budget) await this.budget.record(usage);
        this.calls.push({ egress: req.egressClass, taint, ok: true });
        this.onRequestAudit?.({
          taskId: req.taskId,
          agentId: req.agentId,
          role: req.role,
          providerId: req.providerId,
          modelId: req.modelId,
          egressClass: req.egressClass,
          imageCount: this.countRequestImages(req),
          messageCount: req.messages.length,
          ok: true,
          usage,
        });
        return { ...response, usage, egressClass: req.egressClass };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof VisionUnsupportedError || err instanceof ImageLimitExceededError) throw err;
        if (req.signal?.aborted) break;
        if (attempt === this.maxRetries) break;
        const delay = this.baseBackoffMs * 2 ** attempt;
        this.onRetry?.({ attempt: attempt + 1, delayMs: delay, error: lastError });
        await this.sleep(delay);
      }
    }
    this.calls.push({ egress: req.egressClass, taint, ok: false });
    this.onRequestAudit?.({
      taskId: req.taskId,
      agentId: req.agentId,
      role: req.role,
      providerId: req.providerId,
      modelId: req.modelId,
      egressClass: req.egressClass,
      imageCount: this.countRequestImages(req),
      messageCount: req.messages.length,
      ok: false,
      error: lastError.slice(0, 300),
    });
    throw new RetryExhaustedError(this.maxRetries + 1, lastError);
  }


  /**
   * Stream a completion through the gateway:
   *  1. Enforces egress gate and budget pre-check BEFORE opening the stream.
   *  2. Applies optional redaction to streamed text/reasoning deltas.
   *  3. Falls back gracefully to complete() when the provider has no stream().
   */
  async *stream(req: ModelCompleteRequest): AsyncIterable<ProviderStreamChunk> {
    const provider = this.providers.get(req.providerId);
    if (!provider) throw new Error(`unknown provider: ${req.providerId}`);

    // 1. Egress gate (fail closed) BEFORE opening any stream.
    const { taint, sources } = this.computeContextTaint(req.messages);
    if (!isEgressAllowed(req.egressClass, taint)) {
      this.calls.push({ egress: req.egressClass, taint, ok: false });
      throw new EgressBlockedError(req.egressClass, taint, sources);
    }

    // 1b. Vision capability & image request limits (fail closed, never silent downgrade).
    const entry = this.modelEntry(req.modelId);
    this.assertVisionAndImageLimits(req, entry);

    // 2. Budget pre-check.
    const estimated = estimateCostUsd(entry, this.approxTokens(req), req.maxOutputTokens ?? 2048);
    if (this.budget) await this.budget.check(estimated);

    // 3. Fallback to complete() for providers that do not implement stream().
    if (!provider.stream) {
      const response = await this.complete(req);
      if (response.reasoning) {
        yield { deltaReasoning: this.redact ? this.redact(response.reasoning) : response.reasoning };
      }
      if (response.text) {
        yield { deltaText: this.redact ? this.redact(response.text) : response.text };
      }
      for (let i = 0; i < response.toolCalls.length; i++) {
        const tc = response.toolCalls[i]!;
        yield { toolCallDelta: { index: i, id: tc.id, name: tc.name, argsText: JSON.stringify(tc.args ?? {}) } };
      }
      yield { usage: response.usage, finishReason: response.finishReason, done: true };
      return;
    }

    // 4. True streaming path.
    const usage: ModelUsage = {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      retryTokens: 0,
      costUsd: 0,
    };
    let sawDone = false;
    try {
      for await (const chunk of provider.stream(req, { signal: req.signal })) {
        if (chunk.usage) {
          if (chunk.usage.inputTokens !== undefined) usage.inputTokens = chunk.usage.inputTokens;
          if (chunk.usage.outputTokens !== undefined) usage.outputTokens = chunk.usage.outputTokens;
          if (chunk.usage.reasoningTokens !== undefined) usage.reasoningTokens = chunk.usage.reasoningTokens;
          if (chunk.usage.cachedTokens !== undefined) usage.cachedTokens = chunk.usage.cachedTokens;
          if (chunk.usage.retryTokens !== undefined) usage.retryTokens = chunk.usage.retryTokens;
          if (chunk.usage.costUsd !== undefined) usage.costUsd = chunk.usage.costUsd;
        }
        if (chunk.done) sawDone = true;
        yield {
          ...chunk,
          ...(chunk.deltaText !== undefined && this.redact ? { deltaText: this.redact(chunk.deltaText) } : {}),
          ...(chunk.deltaReasoning !== undefined && this.redact ? { deltaReasoning: this.redact(chunk.deltaReasoning) } : {}),
        };
      }
      if (!sawDone) yield { usage, finishReason: "stop", done: true };
      if (this.budget) await this.budget.record(usage);
      this.calls.push({ egress: req.egressClass, taint, ok: true });
    } catch (err) {
      if (usage.costUsd > 0 && this.budget) await this.budget.record(usage);
      this.calls.push({ egress: req.egressClass, taint, ok: false });
      throw err;
    }
  }

  private approxTokens(req: ModelCompleteRequest): number {
    let chars = req.systemPrompt.length;
    for (const m of req.messages) chars += m.content.length;
    return Math.ceil(chars / 4);
  }
}

/** Simple in-memory budget guard used by the CLI (persisted counters live in the app). */
export class SimpleBudgetGuard implements BudgetGuard {
  private spent = 0;
  constructor(private readonly limitUsd: number) {}

  check(estimatedUsd: number): void {
    if (this.spent + estimatedUsd > this.limitUsd) {
      throw new BudgetExhaustedError(`budget exhausted: spent $${this.spent.toFixed(4)} + estimate $${estimatedUsd.toFixed(4)} > limit $${this.limitUsd.toFixed(2)}`);
    }
  }

  record(usage: ModelUsage): void {
    this.spent += usage.costUsd;
  }

  get spentUsd(): number {
    return this.spent;
  }
}
