import { IMAGE_LIMITS, messageImageParts } from "@capsa/shared-types";
import type {
  EgressClass,
  ModelCompleteRequest,
  ModelEntry,
  ModelProvider,
  ModelResponse,
  ModelToolCall,
  ModelUsage,
  ProviderCallContext,
  ProviderStreamChunk,
  ProviderApi,
  ProviderEntry,
  MessageContentPart,
} from "@capsa/shared-types";

/**
 * Model providers (spec §2.1 / §7.6).
 *
 * Providers are dumb transports: every call still goes through the Model
 * Gateway (egress gate, budget, retry accounting). Providers never see policy,
 * sandbox, workspace or credentials of other systems - the API key is injected
 * at construction time from the Secret Broker and never exposed to tools.
 */

export function zeroUsage(partial: Partial<ModelUsage> = {}): ModelUsage {
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0, ...partial };
}

export interface ScriptedProviderOptions {
  id?: string;
  egressClass?: EgressClass;
  /** Responses are returned in order; the last one repeats when exhausted. */
  responses?: ModelResponse[];
  /** Dynamic handler (overrides `responses`). */
  handler?: (req: ModelCompleteRequest, attempt: number) => ModelResponse | Promise<ModelResponse>;
  modelId?: string;
}

/** Deterministic scripted provider for tests and E2E runs. */
export class ScriptedProvider implements ModelProvider {
  readonly id: string;
  readonly egressClass: EgressClass;
  attempts = 0;
  readonly requests: ModelCompleteRequest[] = [];
  private readonly responses: ModelResponse[];
  private readonly handler?: ScriptedProviderOptions["handler"];
  private readonly modelId?: string;

  constructor(opts: ScriptedProviderOptions = {}) {
    this.id = opts.id ?? "scripted";
    this.egressClass = opts.egressClass ?? "local";
    this.responses = opts.responses ?? [];
    this.handler = opts.handler;
    this.modelId = opts.modelId;
  }

  async complete(req: ModelCompleteRequest): Promise<ModelResponse> {
    const attempt = this.attempts++;
    // Snapshot the request: AgentLoop keeps mutating its history array across turns.
    this.requests.push({ ...req, messages: [...req.messages], tools: [...req.tools] });
    if (this.handler) {
      const res = await this.handler(req, attempt);
      return { ...res, providerId: this.id, modelId: this.modelId ?? req.modelId, egressClass: this.egressClass };
    }
    const res = this.responses[Math.min(attempt, this.responses.length - 1)];
    if (!res) throw new Error("scripted provider has no responses configured");
    return { ...res, providerId: this.id, modelId: this.modelId ?? req.modelId, egressClass: this.egressClass };
  }
}

/**
 * Local deterministic mock model (egress_class: local). No network, no cost.
 *
 * Deterministic protocol for demos/E2E:
 *  - Lines of the form `TOOL_CALL <tool_name> <json-args>` in the latest user
 *    message become tool calls on the first turn (only if that tool is offered).
 *  - Once the last message is a tool result, it replies with a short summary
 *    and no further tool calls (prevents infinite loops).
 *  - Otherwise it returns `Mock response: <first 200 chars of the instruction>`.
 */
export class LocalMockProvider implements ModelProvider {
  readonly id = "local_mock";
  readonly egressClass: EgressClass = "local";
  attempts = 0;

  async complete(req: ModelCompleteRequest): Promise<ModelResponse> {
    this.attempts++;
    const offered = new Set(req.tools.map((t) => t.name));
    const last = req.messages[req.messages.length - 1];
    const usage = zeroUsage({ inputTokens: Math.ceil(req.systemPrompt.length / 4) + req.messages.reduce((s, m) => s + Math.ceil(m.content.length / 4), 0) });
    if (last?.role === "tool") {
      const snippet = last.content.replace(/\s+/g, " ").slice(0, 160);
      return {
        text: `Done. Tool output observed: ${snippet || "(empty)"}`,
        toolCalls: [],
        usage: zeroUsage({ ...usage, outputTokens: 16 }),
        finishReason: "stop",
        providerId: this.id,
        modelId: req.modelId,
        egressClass: "local",
      };
    }
    const userText = last?.role === "user" ? last.content : "";
    const calls = parseToolDirectives(userText, offered);
    if (calls.length > 0) {
      return {
        text: "",
        toolCalls: calls,
        usage: zeroUsage({ ...usage, outputTokens: 32 }),
        finishReason: "tool_calls",
        providerId: this.id,
        modelId: req.modelId,
        egressClass: "local",
      };
    }
    return {
      text: `Mock response: ${userText.replace(/\s+/g, " ").slice(0, 200) || "(no input)"}`,
      toolCalls: [],
      usage: zeroUsage({ ...usage, outputTokens: 20 }),
      finishReason: "stop",
      providerId: this.id,
      modelId: req.modelId,
      egressClass: "local",
    };
  }
}

export function parseToolDirectives(text: string, offeredTools: Set<string>): ModelToolCall[] {
  const calls: ModelToolCall[] = [];
  const re = /^TOOL_CALL\s+([a-z][a-z0-9_]*)\s+(\{.*\})\s*$/gm;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    const name = m[1]!;
    if (!offeredTools.has(name)) continue;
    try {
      const args = JSON.parse(m[2]!) as Record<string, unknown>;
      calls.push({ id: `mock_call_${++i}`, name, args });
    } catch {
      // ignore malformed directive line
    }
  }
  return calls;
}

export interface HttpProviderOptions {
  id: string;
  egressClass: EgressClass;
  apiKey?: string;
  baseUrl?: string;
  pricing?: ModelEntry["pricingPer1mUsd"];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Extra headers merged into the request. */
  headers?: Record<string, string>;
  /** Use native tool_calls / tool_use wire protocol (default true; set false for text fallback). */
  nativeToolProtocol?: boolean;
  /** Read verified raw image bytes from CAS by artifactId right before sending to the provider. */
  readArtifactBytes?: (artifactId: string) => Buffer;
  /** Per-request image payload limits. */
  imageLimits?: { maxImagesPerRequest?: number; maxTotalImageBytes?: number; maxDimension?: number };
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  return anyFn ? anyFn([signal, timeout]) : timeout;
}

function computeCost(pricing: ModelEntry["pricingPer1mUsd"] | undefined, input: number, output: number, cached = 0): number {
  if (!pricing) return 0;
  return (input / 1e6) * pricing.input + (cached / 1e6) * pricing.cachedInput + (output / 1e6) * pricing.output;
}

/** Incremental SSE parser over a fetch ReadableStream<Uint8Array>. */
async function* parseSseStream(
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
): AsyncGenerator<{ event?: string; data: string }> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushFrame = (): { event?: string; data: string } | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return null;
    }
    const frame = { ...(currentEvent ? { event: currentEvent } : {}), data: dataLines.join("\n") };
    currentEvent = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      if (signal?.aborted) throw new Error("ABORTED");
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const rawLine = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (rawLine === "") {
          const frame = flushFrame();
          if (frame) yield frame;
        } else if (rawLine.startsWith(":")) {
          // SSE comment / keep-alive
        } else if (rawLine.startsWith("event:")) {
          currentEvent = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
        nl = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) currentEvent = rawLine.slice(6).trim();
        else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const tail = flushFrame();
    if (tail) yield tail;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}


interface ImageLimitsConfig {
  maxImagesPerRequest: number;
  maxTotalImageBytes: number;
  maxDimension: number;
}

function resolveRequestImages(
  req: ModelCompleteRequest,
  readArtifactBytes: ((artifactId: string) => Buffer) | undefined,
  limits: ImageLimitsConfig,
): Map<string, string> {
  const b64ByArtifact = new Map<string, string>();
  let imageCount = 0;
  let totalBytes = 0;
  for (const m of req.messages) {
    for (const part of messageImageParts(m)) {
      imageCount++;
      if (imageCount > limits.maxImagesPerRequest) {
        throw new Error(`request contains ${imageCount} images, exceeding limit of ${limits.maxImagesPerRequest} per request`);
      }
      if (part.width && part.width > limits.maxDimension) {
        throw new Error(`image width ${part.width}px exceeds limit of ${limits.maxDimension}px`);
      }
      if (part.height && part.height > limits.maxDimension) {
        throw new Error(`image height ${part.height}px exceeds limit of ${limits.maxDimension}px`);
      }
      if (!b64ByArtifact.has(part.artifactId)) {
        if (!readArtifactBytes) {
          throw new Error(`cannot encode image artifact '${part.artifactId}': provider has no CAS artifact reader configured`);
        }
        const bytes = readArtifactBytes(part.artifactId);
        totalBytes += bytes.byteLength;
        if (totalBytes > limits.maxTotalImageBytes) {
          throw new Error(`total image payload ${totalBytes} bytes exceeds request limit of ${limits.maxTotalImageBytes} bytes`);
        }
        b64ByArtifact.set(part.artifactId, bytes.toString("base64"));
      }
    }
  }
  return b64ByArtifact;
}

function openaiPartsForMessage(
  m: { content: string; parts?: MessageContentPart[] },
  images: Map<string, string>,
): string | Record<string, unknown>[] {
  const imgParts = messageImageParts(m);
  if (imgParts.length === 0) return m.content;
  const out: Record<string, unknown>[] = [];
  const parts = m.parts ?? [];
  let sawText = false;
  for (const p of parts) {
    if (p.type === "text") {
      if (p.text.length > 0) {
        out.push({ type: "text", text: p.text });
        sawText = true;
      }
    } else if (p.type === "image") {
      const b64 = images.get(p.artifactId);
      if (!b64) throw new Error(`missing base64 bytes for image artifact '${p.artifactId}'`);
      out.push({
        type: "image_url",
        image_url: {
          url: `data:${p.mimeType};base64,${b64}`,
          detail: p.detail ?? "auto",
        },
      });
    }
  }
  if (!sawText && m.content.length > 0) {
    out.unshift({ type: "text", text: m.content });
  }
  return out;
}

/** OpenAI-compatible chat completions provider (also used for local Ollama / vLLM). */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  readonly egressClass: EgressClass;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pricing?: ModelEntry["pricingPer1mUsd"];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly nativeToolProtocol: boolean;
  private readonly readArtifactBytes?: (artifactId: string) => Buffer;
  private readonly imageLimits: ImageLimitsConfig;

  constructor(opts: HttpProviderOptions) {
    this.id = opts.id;
    this.egressClass = opts.egressClass;
    this.apiKey = opts.apiKey ?? "";
    this.baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.pricing = opts.pricing;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.headers = opts.headers ?? {};
    this.nativeToolProtocol = opts.nativeToolProtocol ?? true;
    this.readArtifactBytes = opts.readArtifactBytes;
    this.imageLimits = {
      maxImagesPerRequest: opts.imageLimits?.maxImagesPerRequest ?? IMAGE_LIMITS.defaultMaxImagesPerRequest,
      maxTotalImageBytes: opts.imageLimits?.maxTotalImageBytes ?? IMAGE_LIMITS.defaultMaxTotalImageBytes,
      maxDimension: opts.imageLimits?.maxDimension ?? IMAGE_LIMITS.defaultMaxDimension,
    };
  }

  private buildBody(req: ModelCompleteRequest, stream: boolean): Record<string, unknown> {
    const images = resolveRequestImages(req, this.readArtifactBytes, this.imageLimits);
    const messages: Record<string, unknown>[] = [{ role: "system", content: req.systemPrompt }];
    for (const m of req.messages) {
      if (this.nativeToolProtocol && m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
          })),
        });
      } else if (m.role === "tool") {
        if (this.nativeToolProtocol && m.toolCallId) {
          messages.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
        } else {
          messages.push({ role: "user", content: `[tool result${m.toolName ? ` ${m.toolName}` : ""}]\n${m.content}` });
        }
      } else {
        messages.push({ role: m.role, content: openaiPartsForMessage(m, images) });
      }
    }
    const body: Record<string, unknown> = {
      model: req.modelId,
      messages,
      max_tokens: req.maxOutputTokens ?? 2048,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.jsonSchema },
      }));
      body.tool_choice = "auto";
    }
    return body;
  }

  private requestHeaders(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...this.headers,
    };
  }

  async complete(req: ModelCompleteRequest, ctx?: ProviderCallContext): Promise<ModelResponse> {
    if (this.apiKey === "" && this.egressClass !== "local") throw new Error(`missing credentials for provider ${this.id}`);
    const body = this.buildBody(req, false);
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
      signal: combineSignals(ctx?.signal ?? req.signal, ctx?.timeoutMs ?? this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`provider ${this.id} HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    const choice = json.choices?.[0];
    if (!choice) throw new Error(`provider ${this.id}: empty response`);
    const toolCalls: ModelToolCall[] = [];
    for (const call of choice.message?.tool_calls ?? []) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = { _raw: call.function.arguments };
      }
      toolCalls.push({ id: call.id, name: call.function.name, args });
    }
    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const rawCached = json.usage?.prompt_tokens_details?.cached_tokens;
    const cachedTokensMeasured = typeof rawCached === "number";
    const cachedTokens = cachedTokensMeasured ? rawCached : 0;
    const finish = choice.finish_reason === "tool_calls" || toolCalls.length > 0 ? "tool_calls" : choice.finish_reason === "length" ? "length" : "stop";
    const reasoning = choice.message?.reasoning_content ?? undefined;
    return {
      text: choice.message?.content ?? "",
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      usage: zeroUsage({ inputTokens, outputTokens, cachedTokens, cachedTokensMeasured, costUsd: computeCost(this.pricing, inputTokens, outputTokens, cachedTokens) }),
      finishReason: finish,
      providerId: this.id,
      modelId: req.modelId,
      egressClass: this.egressClass,
    };
  }

  async *stream(req: ModelCompleteRequest, ctx?: ProviderCallContext): AsyncIterable<ProviderStreamChunk> {
    if (this.apiKey === "" && this.egressClass !== "local") throw new Error(`missing credentials for provider ${this.id}`);
    const signal = combineSignals(ctx?.signal ?? req.signal, ctx?.timeoutMs ?? this.timeoutMs);
    const body = this.buildBody(req, true);
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`provider ${this.id} HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    let sawToolCalls = false;
    let lastFinish: ModelResponse["finishReason"] = "stop";
    for await (const frame of parseSseStream(res.body, signal)) {
      if (frame.data === "[DONE]") break;
      let parsed: {
        choices?: {
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
          };
          finish_reason?: string | null;
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      try {
        parsed = JSON.parse(frame.data) as typeof parsed;
      } catch {
        continue;
      }
      const choice = parsed.choices?.[0];
      const delta = choice?.delta;
      if (delta?.content) yield { deltaText: delta.content };
      const rDelta = delta?.reasoning_content ?? delta?.reasoning;
      if (rDelta) yield { deltaReasoning: rDelta };
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          sawToolCalls = true;
          yield {
            toolCallDelta: {
              index: tc.index ?? 0,
              ...(tc.id ? { id: tc.id } : {}),
              ...(tc.function?.name ? { name: tc.function.name } : {}),
              ...(tc.function?.arguments ? { argsText: tc.function.arguments } : {}),
            },
          };
        }
      }
      if (choice?.finish_reason) {
        lastFinish =
          choice.finish_reason === "tool_calls" || sawToolCalls
            ? "tool_calls"
            : choice.finish_reason === "length"
              ? "length"
              : "stop";
      }
      if (parsed.usage) {
        const inputTokens = parsed.usage.prompt_tokens ?? 0;
        const outputTokens = parsed.usage.completion_tokens ?? 0;
        const rawCached = parsed.usage.prompt_tokens_details?.cached_tokens;
        const cachedTokensMeasured = typeof rawCached === "number";
        const cachedTokens = cachedTokensMeasured ? rawCached : 0;
        yield {
          usage: {
            inputTokens,
            outputTokens,
            cachedTokens,
            cachedTokensMeasured,
            costUsd: computeCost(this.pricing, inputTokens, outputTokens, cachedTokens),
          },
        };
      }
    }
    yield { finishReason: sawToolCalls ? "tool_calls" : lastFinish, done: true };
  }
}

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

/** Anthropic Messages API provider (native tool_use/tool_result + SSE streaming). */
export class AnthropicProvider implements ModelProvider {
  readonly id: string;
  readonly egressClass: EgressClass;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pricing?: ModelEntry["pricingPer1mUsd"];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly version: string;
  private readonly headers: Record<string, string>;
  private readonly nativeToolProtocol: boolean;
  private readonly readArtifactBytes?: (artifactId: string) => Buffer;
  private readonly imageLimits: ImageLimitsConfig;

  constructor(opts: HttpProviderOptions) {
    this.id = opts.id;
    this.egressClass = opts.egressClass;
    this.apiKey = opts.apiKey ?? "";
    this.baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.pricing = opts.pricing;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.headers = opts.headers ?? {};
    this.version = this.headers["anthropic-version"] ?? "2023-06-01";
    this.nativeToolProtocol = opts.nativeToolProtocol ?? true;
    this.readArtifactBytes = opts.readArtifactBytes;
    this.imageLimits = {
      maxImagesPerRequest: opts.imageLimits?.maxImagesPerRequest ?? IMAGE_LIMITS.defaultMaxImagesPerRequest,
      maxTotalImageBytes: opts.imageLimits?.maxTotalImageBytes ?? IMAGE_LIMITS.defaultMaxTotalImageBytes,
      maxDimension: opts.imageLimits?.maxDimension ?? IMAGE_LIMITS.defaultMaxDimension,
    };
  }

  private buildBody(req: ModelCompleteRequest, stream: boolean): Record<string, unknown> {
    const images = resolveRequestImages(req, this.readArtifactBytes, this.imageLimits);
    const messages: { role: "user" | "assistant"; content: AnthropicBlock[] }[] = [];
    const pushBlocks = (role: "user" | "assistant", blocks: AnthropicBlock[]): void => {
      if (blocks.length === 0) return;
      const last = messages[messages.length - 1];
      if (last && last.role === role) last.content.push(...blocks);
      else messages.push({ role, content: [...blocks] });
    };

    for (const m of req.messages) {
      if (m.role === "assistant") {
        const blocks: AnthropicBlock[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        if (this.nativeToolProtocol && m.toolCalls && m.toolCalls.length > 0) {
          for (const tc of m.toolCalls) {
            blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args ?? {} });
          }
        }
        if (blocks.length === 0) blocks.push({ type: "text", text: "" });
        pushBlocks("assistant", blocks);
      } else if (m.role === "tool") {
        if (this.nativeToolProtocol && m.toolCallId) {
          pushBlocks("user", [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.content }]);
        } else {
          pushBlocks("user", [{ type: "text", text: `[tool result${m.toolName ? ` ${m.toolName}` : ""}]\n${m.content}` }]);
        }
      } else {
        const imgParts = messageImageParts(m);
        if (imgParts.length > 0 && m.parts) {
          const blocks: AnthropicBlock[] = [];
          let sawText = false;
          for (const p of m.parts) {
            if (p.type === "text") {
              if (p.text.length > 0) {
                blocks.push({ type: "text", text: p.text });
                sawText = true;
              }
            } else if (p.type === "image") {
              const b64 = images.get(p.artifactId);
              if (!b64) throw new Error(`missing base64 bytes for image artifact '${p.artifactId}'`);
              blocks.push({ type: "image", source: { type: "base64", media_type: p.mimeType, data: b64 } });
            }
          }
          if (!sawText && m.content.length > 0) blocks.unshift({ type: "text", text: m.content });
          pushBlocks("user", blocks);
        } else {
          pushBlocks("user", [{ type: "text", text: m.content }]);
        }
      }
    }
    if (messages.length === 0) messages.push({ role: "user", content: [{ type: "text", text: "(empty)" }] });
    return {
      model: req.modelId,
      max_tokens: req.maxOutputTokens ?? 2048,
      system: req.systemPrompt,
      messages,
      ...(stream ? { stream: true } : {}),
      ...(req.tools.length > 0
        ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.jsonSchema })) }
        : {}),
    };
  }

  private requestHeaders(): Record<string, string> {
    return {
      "content-type": "application/json",
      "x-api-key": this.apiKey,
      "anthropic-version": this.version,
      ...this.headers,
    };
  }

  async complete(req: ModelCompleteRequest, ctx?: ProviderCallContext): Promise<ModelResponse> {
    if (!this.apiKey) throw new Error(`missing credentials for provider ${this.id}`);
    const body = this.buildBody(req, false);
    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
      signal: combineSignals(ctx?.signal ?? req.signal, ctx?.timeoutMs ?? this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`provider ${this.id} HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    const json = (await res.json()) as {
      content?: { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown> }[];
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
    };
    let text = "";
    let reasoning: string | undefined;
    const toolCalls: ModelToolCall[] = [];
    for (const block of json.content ?? []) {
      if (block.type === "text" && block.text) text += block.text;
      else if (block.type === "thinking" && block.thinking) reasoning = (reasoning ?? "") + block.thinking;
      else if (block.type === "tool_use" && block.name) {
        toolCalls.push({ id: block.id ?? `toolu_${toolCalls.length + 1}`, name: block.name, args: block.input ?? {} });
      }
    }
    const inputTokens = json.usage?.input_tokens ?? 0;
    const outputTokens = json.usage?.output_tokens ?? 0;
    const rawCached = json.usage?.cache_read_input_tokens;
    const cachedTokensMeasured = typeof rawCached === "number";
    const cachedTokens = cachedTokensMeasured ? rawCached : 0;
    return {
      text,
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      usage: zeroUsage({ inputTokens, outputTokens, cachedTokens, cachedTokensMeasured, costUsd: computeCost(this.pricing, inputTokens, outputTokens, cachedTokens) }),
      finishReason: toolCalls.length > 0 ? "tool_calls" : json.stop_reason === "max_tokens" ? "length" : "stop",
      providerId: this.id,
      modelId: req.modelId,
      egressClass: this.egressClass,
    };
  }

  async *stream(req: ModelCompleteRequest, ctx?: ProviderCallContext): AsyncIterable<ProviderStreamChunk> {
    if (!this.apiKey) throw new Error(`missing credentials for provider ${this.id}`);
    const signal = combineSignals(ctx?.signal ?? req.signal, ctx?.timeoutMs ?? this.timeoutMs);
    const body = this.buildBody(req, true);
    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`provider ${this.id} HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    const blockToToolIndex = new Map<number, number>();
    let nextToolIndex = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let lastFinish: ModelResponse["finishReason"] = "stop";

    for await (const frame of parseSseStream(res.body, signal)) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      const evType = (typeof ev.type === "string" ? ev.type : frame.event) ?? "";
      if (evType === "message_start") {
        const msg = ev.message as { usage?: { input_tokens?: number; cache_read_input_tokens?: number } } | undefined;
        inputTokens = msg?.usage?.input_tokens ?? inputTokens;
        cachedTokens = msg?.usage?.cache_read_input_tokens ?? cachedTokens;
        yield {
          usage: {
            inputTokens,
            cachedTokens,
            costUsd: computeCost(this.pricing, inputTokens, outputTokens, cachedTokens),
          },
        };
      } else if (evType === "content_block_start") {
        const blockIdx = typeof ev.index === "number" ? ev.index : 0;
        const cb = ev.content_block as { type?: string; id?: string; name?: string; text?: string } | undefined;
        if (cb?.type === "tool_use" && cb.name) {
          const toolIdx = nextToolIndex++;
          blockToToolIndex.set(blockIdx, toolIdx);
          yield {
            toolCallDelta: {
              index: toolIdx,
              id: cb.id ?? `toolu_${toolIdx + 1}`,
              name: cb.name,
            },
          };
        } else if (cb?.type === "text" && cb.text) {
          yield { deltaText: cb.text };
        }
      } else if (evType === "content_block_delta") {
        const blockIdx = typeof ev.index === "number" ? ev.index : 0;
        const delta = ev.delta as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined;
        if (delta?.type === "text_delta" && delta.text) {
          yield { deltaText: delta.text };
        } else if (delta?.type === "thinking_delta" && delta.thinking) {
          yield { deltaReasoning: delta.thinking };
        } else if (delta?.type === "input_json_delta" && delta.partial_json) {
          const toolIdx = blockToToolIndex.get(blockIdx) ?? 0;
          yield { toolCallDelta: { index: toolIdx, argsText: delta.partial_json } };
        }
      } else if (evType === "message_delta") {
        const delta = ev.delta as { stop_reason?: string } | undefined;
        const usage = ev.usage as { output_tokens?: number } | undefined;
        if (usage?.output_tokens !== undefined) {
          outputTokens = usage.output_tokens;
          yield {
            usage: {
              inputTokens,
              outputTokens,
              cachedTokens,
              costUsd: computeCost(this.pricing, inputTokens, outputTokens, cachedTokens),
            },
          };
        }
        if (delta?.stop_reason) {
          lastFinish =
            delta.stop_reason === "tool_use" || nextToolIndex > 0
              ? "tool_calls"
              : delta.stop_reason === "max_tokens"
                ? "length"
                : "stop";
        }
      } else if (evType === "message_stop") {
        break;
      }
    }
    yield { finishReason: nextToolIndex > 0 ? "tool_calls" : lastFinish, done: true };
  }
}

export interface CreateProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Matching `providers:` entry from models.yaml (custom endpoints). */
  provider?: ProviderEntry;
  /** Read verified raw image bytes from CAS by artifactId. */
  readArtifactBytes?: (artifactId: string) => Buffer;
  /** Per-request image payload limits. */
  imageLimits?: { maxImagesPerRequest?: number; maxTotalImageBytes?: number; maxDimension?: number };
}

export function inferProviderApi(providerId: string): ProviderApi | undefined {
  const id = providerId.toLowerCase();
  if (id === "local_mock" || id === "mock") return "mock";
  if (id === "local_ollama" || id === "ollama") return "ollama";
  if (id === "anthropic_api" || id === "anthropic") return "anthropic";
  if (id === "openai_api" || id === "openai" || id === "openai_compatible" || id === "vendor_api") return "openai";
  return undefined;
}

/** Build a provider for a model registry entry. Credentials are injected, never read from env here. */
export function createProvider(entry: ModelEntry, opts: CreateProviderOptions = {}): ModelProvider {
  const provider = entry.provider;
  const cfg = opts.provider;
  const api: ProviderApi | undefined = entry.api ?? cfg?.api ?? inferProviderApi(provider);
  if (!api) throw new Error(`unsupported provider '${provider}' for model ${entry.id} (set api: openai|anthropic|mock|ollama in models.yaml)`);
  const baseUrl = opts.baseUrl ?? entry.baseUrl ?? cfg?.baseUrl;
  const timeoutMs = opts.timeoutMs ?? entry.timeoutMs ?? cfg?.timeoutMs;
  const headers = { ...(cfg?.headers ?? {}), ...(entry.headers ?? {}), ...(opts.headers ?? {}) };
  const nativeToolProtocol = entry.nativeToolProtocol ?? cfg?.nativeToolProtocol ?? true;

  if (api === "mock") return new LocalMockProvider();
  if (api === "ollama") {
    return new OpenAICompatibleProvider({
      id: provider,
      egressClass: entry.egressClass,
      apiKey: opts.apiKey ?? "ollama",
      baseUrl: baseUrl ?? "http://127.0.0.1:11434/v1",
      pricing: entry.pricingPer1mUsd,
      fetchImpl: opts.fetchImpl,
      timeoutMs,
      headers,
      nativeToolProtocol,
      ...(opts.readArtifactBytes ? { readArtifactBytes: opts.readArtifactBytes } : {}),
      ...(opts.imageLimits ? { imageLimits: opts.imageLimits } : {}),
    });
  }
  if (api === "anthropic") {
    return new AnthropicProvider({
      id: provider,
      egressClass: entry.egressClass,
      apiKey: opts.apiKey,
      baseUrl,
      pricing: entry.pricingPer1mUsd,
      fetchImpl: opts.fetchImpl,
      timeoutMs,
      headers,
      nativeToolProtocol,
      ...(opts.readArtifactBytes ? { readArtifactBytes: opts.readArtifactBytes } : {}),
      ...(opts.imageLimits ? { imageLimits: opts.imageLimits } : {}),
    });
  }
  if (api === "openai") {
    return new OpenAICompatibleProvider({
      id: provider,
      egressClass: entry.egressClass,
      apiKey: opts.apiKey,
      baseUrl,
      pricing: entry.pricingPer1mUsd,
      fetchImpl: opts.fetchImpl,
      timeoutMs,
      headers,
      nativeToolProtocol,
      ...(opts.readArtifactBytes ? { readArtifactBytes: opts.readArtifactBytes } : {}),
      ...(opts.imageLimits ? { imageLimits: opts.imageLimits } : {}),
    });
  }
  throw new Error(`unsupported provider api '${String(api)}' for model ${entry.id}`);
}
