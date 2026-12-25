import { CapsaError, type EgressClass, type ModelUsage } from "@capsa/shared-types";

export interface ProviderMessage {
  readonly role: string;
  readonly content: string;
}

export interface ProviderToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export type ProviderEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_call"; readonly call: ProviderToolCall }
  | { readonly type: "usage"; readonly usage: ModelUsage }
  | { readonly type: "done" }
  | {
      readonly type: "error";
      readonly status: number;
      readonly message: string;
      readonly retryAfterMs?: number;
    };

export interface ProviderRequest {
  readonly model: string;
  readonly messages: readonly ProviderMessage[];
  readonly signal: AbortSignal;
  readonly idempotencyKey: string;
}

export interface ModelProvider {
  readonly id: string;
  readonly egressClass: EgressClass;
  readonly supportsVision?: boolean;
  stream(request: ProviderRequest): AsyncIterable<ProviderEvent>;
}

export class ProviderRequestError extends CapsaError {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super("PROVIDER", message);
    this.status = status;
    this.retryable = status === 429 || status >= 500;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

export type MockStep =
  | { readonly kind: "final"; readonly text: string; readonly usage?: Partial<ModelUsage> }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly arguments: Record<string, unknown>;
      readonly text?: string;
    }
  | {
      readonly kind: "tools";
      readonly calls: readonly {
        readonly name: string;
        readonly arguments: Record<string, unknown>;
      }[];
      readonly text?: string;
    }
  | { readonly kind: "transient"; readonly status?: number; readonly retryAfterMs?: number }
  | { readonly kind: "disconnect" };

const EMPTY_USAGE: ModelUsage = {
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  retryTokens: 0,
  costUsd: 0,
};

/** Deterministic provider. Each `stream` call consumes one scripted step. */
export class MockModelProvider implements ModelProvider {
  readonly seen: string[] = [];
  private cursor = 0;

  constructor(
    private readonly steps: readonly MockStep[],
    readonly egressClass: EgressClass = "local",
    readonly id = "mock",
  ) {}

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.seen.push(request.messages.map((message) => message.content).join("\n"));
    const step = this.steps[this.cursor] ?? { kind: "final" as const, text: "" };
    this.cursor += 1;
    if (step.kind === "transient") {
      yield {
        type: "error",
        status: step.status ?? 503,
        message: "transient provider failure",
        ...(step.retryAfterMs === undefined ? {} : { retryAfterMs: step.retryAfterMs }),
      };
      return;
    }
    if (step.kind === "disconnect") {
      throw new ProviderRequestError(503, "stream disconnected before any output");
    }
    if (step.kind === "tool" || step.kind === "tools") {
      if (step.text) yield { type: "text", text: step.text };
      const calls =
        step.kind === "tool" ? [{ name: step.name, arguments: step.arguments }] : step.calls;
      let index = 0;
      for (const call of calls) {
        index += 1;
        yield {
          type: "tool_call",
          call: { id: `call_${index}`, name: call.name, arguments: call.arguments },
        };
      }
      yield { type: "usage", usage: { ...EMPTY_USAGE, outputTokens: 8, costUsd: 0.001 } };
      yield { type: "done" };
      return;
    }
    yield { type: "text", text: step.text };
    const usage = { ...EMPTY_USAGE, outputTokens: step.text.length, costUsd: 0.001, ...step.usage };
    yield { type: "usage", usage };
    yield { type: "done" };
  }
}

export interface HttpProviderOptions {
  readonly id: string;
  readonly egressClass?: EgressClass;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetchImpl?: typeof fetch;
}

export function openAiProvider(options: HttpProviderOptions): ModelProvider {
  return new HttpModelProvider("openai", options);
}

export function anthropicProvider(options: HttpProviderOptions): ModelProvider {
  return new HttpModelProvider("anthropic", options);
}

class HttpModelProvider implements ModelProvider {
  readonly id: string;
  readonly egressClass: EgressClass;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly wire: "openai" | "anthropic",
    private readonly options: HttpProviderOptions,
  ) {
    this.id = options.id;
    this.egressClass = options.egressClass ?? "public_cloud";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderEvent> {
    const response = await this.fetchImpl(this.url(), {
      method: "POST",
      headers: this.headers(request.idempotencyKey),
      body: JSON.stringify(this.body(request)),
      signal: request.signal,
    });
    if (!response.ok) {
      const retryAfter = retryAfterMs(response.headers.get("retry-after"));
      throw new ProviderRequestError(
        response.status,
        `Provider ${this.id} returned ${response.status}.`,
        retryAfter,
      );
    }
    if (this.wire === "openai") yield* readOpenAiSse(response, request.signal);
    else yield* readAnthropicSse(response, request.signal);
  }

  private url(): string {
    const base = this.options.baseUrl.replace(/\/$/, "");
    return this.wire === "openai" ? `${base}/chat/completions` : `${base}/v1/messages`;
  }

  private headers(idempotencyKey: string): Record<string, string> {
    if (this.wire === "openai") {
      return {
        authorization: `Bearer ${this.options.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      };
    }
    return {
      "x-api-key": this.options.apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    };
  }

  private body(request: ProviderRequest): Record<string, unknown> {
    if (this.wire === "openai") {
      return { model: request.model, messages: request.messages, stream: true };
    }
    const system = request.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content);
    const messages = request.messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.content,
      }));
    return {
      model: request.model,
      max_tokens: 4096,
      stream: true,
      ...(system.length > 0 ? { system: system.join("\n") } : {}),
      messages,
    };
  }
}

export function retryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - Date.now());
}

export async function* readSse(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  while (!signal.aborted) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const parts = buffer.split("\n");
    buffer = parts.pop() ?? "";
    let event = "message";
    const data: string[] = [];
    for (const line of parts) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      else if (line.trim() === "" && data.length > 0) {
        yield { event, data: data.join("\n") };
        event = "message";
        data.length = 0;
      }
    }
  }
}

async function* readOpenAiSse(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  let text = "";
  const tools = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const frame of readSse(response, signal)) {
    if (frame.data === "[DONE]") break;
    const parsed = JSON.parse(frame.data) as {
      choices?: {
        delta?: {
          content?: string;
          tool_calls?: {
            index: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const delta = parsed.choices?.[0]?.delta;
    if (delta?.content) {
      text += delta.content;
      yield { type: "text", text: delta.content };
    }
    for (const call of delta?.tool_calls ?? []) {
      const current = tools.get(call.index) ?? {
        id: call.id ?? `call_${call.index}`,
        name: "",
        arguments: "",
      };
      if (call.id) current.id = call.id;
      if (call.function?.name) current.name += call.function.name;
      if (call.function?.arguments) current.arguments += call.function.arguments;
      tools.set(call.index, current);
    }
    if (parsed.usage) {
      yield {
        type: "usage",
        usage: {
          inputTokens: parsed.usage.prompt_tokens ?? 0,
          outputTokens: parsed.usage.completion_tokens ?? 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          retryTokens: 0,
          costUsd: 0,
        },
      };
    }
  }
  for (const call of tools.values()) {
    yield {
      type: "tool_call",
      call: { id: call.id, name: call.name, arguments: parseArgs(call.arguments) },
    };
  }
  if (text.length === 0 && tools.size === 0) {
    yield { type: "usage", usage: { ...EMPTY_USAGE } };
  }
  yield { type: "done" };
}

async function* readAnthropicSse(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const tools = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const frame of readSse(response, signal)) {
    const parsed = JSON.parse(frame.data) as {
      type?: string;
      index?: number;
      content_block?: { type?: string; id?: string; name?: string };
      delta?: { type?: string; text?: string; partial_json?: string };
      usage?: { input_tokens?: number; output_tokens?: number };
      message?: { usage?: { input_tokens?: number; output_tokens?: number } };
    };
    if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
      tools.set(parsed.index ?? 0, {
        id: parsed.content_block.id ?? `call_${parsed.index ?? 0}`,
        name: parsed.content_block.name ?? "",
        arguments: "",
      });
    }
    if (
      parsed.type === "content_block_delta" &&
      parsed.delta?.type === "text_delta" &&
      parsed.delta.text
    ) {
      yield { type: "text", text: parsed.delta.text };
    }
    if (parsed.type === "content_block_delta" && parsed.delta?.type === "input_json_delta") {
      const current = tools.get(parsed.index ?? 0);
      if (current) current.arguments += parsed.delta.partial_json ?? "";
    }
    const usage = parsed.usage ?? parsed.message?.usage;
    if (parsed.type === "message_delta" && usage) {
      yield {
        type: "usage",
        usage: {
          inputTokens: usage.input_tokens ?? 0,
          outputTokens: usage.output_tokens ?? 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          retryTokens: 0,
          costUsd: 0,
        },
      };
    }
  }
  for (const call of tools.values()) {
    yield {
      type: "tool_call",
      call: { id: call.id, name: call.name, arguments: parseArgs(call.arguments) },
    };
  }
  yield { type: "done" };
}

function parseArgs(raw: string): Record<string, unknown> {
  if (raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return { value: parsed };
}
