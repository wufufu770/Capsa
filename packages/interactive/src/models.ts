import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { EgressClass, ModelCapabilities, ModelEntry, ModelRegistryFile, ModelRouting, ProviderApi, ProviderEntry, TaintedMessage } from "@capsa/shared-types";
import { isEgressAllowed, maxTaintOf } from "@capsa/shared-types";

/**
 * Model capability registry, role routing and thinking depth (spec §9.2, §9.3).
 * Built-in defaults + user override at `~/.config/capsa/models.yaml`.
 */
export const DEFAULT_MODEL_ID = "capsa-local-default";
export const DEFAULT_MODELS: ModelEntry[] = [
  {
    id: DEFAULT_MODEL_ID,
    provider: "local_mock",
    egressClass: "local",
    contextLimit: 131_072,
    qualityWindow: 65_536,
    supportsReasoning: false,
    supportsPromptCache: "none",
    pricingPer1mUsd: { input: 0, cachedInput: 0, output: 0 },
    supportsVision: false,
  },
  {
    id: "claude-sonnet-4-6",
    provider: "anthropic_api",
    egressClass: "public_cloud",
    contextLimit: 200_000,
    qualityWindow: 160_000,
    supportsReasoning: true,
    supportsPromptCache: "explicit_breakpoints",
    pricingPer1mUsd: { input: 3.0, cachedInput: 0.3, output: 15.0 },
    supportsVision: true,
  },
  {
    id: "qwen2.5-coder-32b-local",
    provider: "local_ollama",
    egressClass: "local",
    contextLimit: 131_072,
    qualityWindow: 65_536,
    supportsReasoning: false,
    supportsPromptCache: "none",
    pricingPer1mUsd: { input: 0, cachedInput: 0, output: 0 },
    supportsVision: false,
  },
];

export const DEFAULT_ROUTING: ModelRouting = {
  main: DEFAULT_MODEL_ID,
  branch: DEFAULT_MODEL_ID,
  stageB: DEFAULT_MODEL_ID,
  compaction: DEFAULT_MODEL_ID,
};

export function parseEgressClass(value: unknown): EgressClass {
  if (typeof value !== "string") return "local";
  const v = value.trim().toLowerCase();
  if (v === "local") return "local";
  if (v === "private_enterprise" || v.startsWith("private_enterprise:")) return "private_enterprise";
  if (v === "public_cloud" || v.startsWith("vendor_cloud:") || v.startsWith("public_cloud:")) return "public_cloud";
  return "public_cloud";
}

function isProviderApi(v: unknown): v is ProviderApi {
  return v === "openai" || v === "anthropic" || v === "mock" || v === "ollama";
}

function parseHeaders(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}


function parseCapabilities(raw: Record<string, unknown>): { supportsVision?: boolean; capabilities?: Partial<ModelCapabilities> } {
  const capRaw = typeof raw.capabilities === "object" && raw.capabilities !== null && !Array.isArray(raw.capabilities)
    ? (raw.capabilities as Record<string, unknown>)
    : undefined;
  const caps: Partial<ModelCapabilities> = {};
  if (capRaw) {
    if (typeof capRaw.text_input === "boolean") caps.textInput = capRaw.text_input;
    else if (typeof capRaw.textInput === "boolean") caps.textInput = capRaw.textInput;
    if (typeof capRaw.image_input === "boolean") caps.imageInput = capRaw.image_input;
    else if (typeof capRaw.imageInput === "boolean") caps.imageInput = capRaw.imageInput;
    else if (typeof capRaw.vision === "boolean") caps.imageInput = capRaw.vision;
    if (typeof capRaw.streaming === "boolean") caps.streaming = capRaw.streaming;
    if (typeof capRaw.tool_calling === "boolean") caps.toolCalling = capRaw.tool_calling;
    else if (typeof capRaw.toolCalling === "boolean") caps.toolCalling = capRaw.toolCalling;
  }
  const explicitVision =
    typeof caps.imageInput === "boolean"
      ? caps.imageInput
      : typeof raw.supports_vision === "boolean"
        ? raw.supports_vision
        : typeof raw.vision === "boolean"
          ? raw.vision
          : undefined;
  if (explicitVision !== undefined && caps.imageInput === undefined) {
    caps.imageInput = explicitVision;
  }
  return {
    ...(explicitVision !== undefined ? { supportsVision: explicitVision } : {}),
    ...(Object.keys(caps).length > 0 ? { capabilities: caps } : {}),
  };
}

function parseModelEntry(raw: Record<string, unknown>): ModelEntry | null {
  if (typeof raw.id !== "string" || raw.id.trim() === "") return null;
  if (typeof raw.provider !== "string") return null;
  const contextLimit = typeof raw.context_limit === "number" && raw.context_limit > 0 ? raw.context_limit : 128_000;
  const qualityWindow = typeof raw.quality_window === "number" && raw.quality_window > 0 ? raw.quality_window : Math.min(contextLimit, 256_000);
  const pricing = (raw.pricing_per_1m_usd ?? {}) as Record<string, unknown>;
  const cache = raw.supports_prompt_cache;
  const headers = parseHeaders(raw.headers);
  return {
    id: raw.id,
    provider: raw.provider,
    egressClass: parseEgressClass(raw.egress_class),
    contextLimit,
    qualityWindow,
    supportsReasoning: raw.supports_reasoning === true,
    supportsPromptCache: cache === "automatic" || cache === "explicit_breakpoints" ? cache : "none",
    pricingPer1mUsd: {
      input: typeof pricing.input === "number" ? pricing.input : 0,
      cachedInput: typeof pricing.cached_input === "number" ? pricing.cached_input : 0,
      output: typeof pricing.output === "number" ? pricing.output : 0,
    },
    ...(parseCapabilities(raw)),
    ...(isProviderApi(raw.api) ? { api: raw.api } : {}),
    ...(typeof raw.base_url === "string" && raw.base_url.trim() ? { baseUrl: raw.base_url.trim() } : {}),
    ...(typeof raw.api_key_env === "string" && raw.api_key_env.trim() ? { apiKeyEnv: raw.api_key_env.trim() } : {}),
    ...(headers ? { headers } : {}),
    ...(typeof raw.timeout_ms === "number" && raw.timeout_ms > 0 ? { timeoutMs: raw.timeout_ms } : {}),
  };
}

export function parseProviderEntry(raw: Record<string, unknown>): ProviderEntry | null {
  if (typeof raw.id !== "string" || raw.id.trim() === "") return null;
  const headers = parseHeaders(raw.headers);
  const egress = typeof raw.egress_class === "string" ? parseEgressClass(raw.egress_class) : undefined;
  return {
    id: raw.id.trim(),
    ...(isProviderApi(raw.api) ? { api: raw.api } : {}),
    ...(typeof raw.base_url === "string" && raw.base_url.trim() ? { baseUrl: raw.base_url.trim() } : {}),
    ...(typeof raw.api_key_env === "string" && raw.api_key_env.trim() ? { apiKeyEnv: raw.api_key_env.trim() } : {}),
    ...(headers ? { headers } : {}),
    ...(typeof raw.timeout_ms === "number" && raw.timeout_ms > 0 ? { timeoutMs: raw.timeout_ms } : {}),
    ...(egress ? { egressClass: egress } : {}),
  };
}

export interface LoadedRegistry {
  registry: ModelRegistryFile;
  warnings: string[];
}

/** Merge built-in models with `~/.config/capsa/models.yaml` (user overrides built-in by id). */
export function loadModelRegistry(configDir: string): LoadedRegistry {
  const warnings: string[] = [];
  const byId = new Map<string, ModelEntry>(DEFAULT_MODELS.map((m) => [m.id, m]));
  let routing: ModelRouting = { ...DEFAULT_ROUTING };
  let providers: ProviderEntry[] = [];
  const file = join(configDir, "models.yaml");
  if (existsSync(file)) {
    try {
      const parsed = parseYaml(readFileSync(file, "utf8")) as { models?: unknown; routing?: unknown; providers?: unknown } | null;
      if (parsed && Array.isArray(parsed.models)) {
        for (const raw of parsed.models) {
          if (typeof raw !== "object" || raw === null) continue;
          const entry = parseModelEntry(raw as Record<string, unknown>);
          if (entry) byId.set(entry.id, entry);
          else warnings.push(`models.yaml: invalid model entry ${JSON.stringify(raw).slice(0, 80)}`);
        }
      }
      if (parsed && Array.isArray(parsed.providers)) {
        for (const raw of parsed.providers) {
          if (typeof raw !== "object" || raw === null) continue;
          const entry = parseProviderEntry(raw as Record<string, unknown>);
          if (entry) providers.push(entry);
          else warnings.push(`models.yaml: invalid provider entry ${JSON.stringify(raw).slice(0, 80)}`);
        }
      }
      if (parsed && typeof parsed.routing === "object" && parsed.routing !== null) {
        const r = parsed.routing as Record<string, unknown>;
        routing = {
          main: typeof r.main === "string" ? r.main : routing.main,
          branch: typeof r.branch === "string" ? r.branch : routing.branch,
          stageB: typeof r.stage_b === "string" ? r.stage_b : typeof r.stageB === "string" ? r.stageB : routing.stageB,
          compaction: typeof r.compaction === "string" ? r.compaction : routing.compaction,
        };
      }
    } catch (err) {
      warnings.push(`models.yaml: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { registry: { models: [...byId.values()], routing, ...(providers.length > 0 ? { providers } : {}) }, warnings };
}

export function saveModelRegistry(file: string, registry: ModelRegistryFile): void {
  const data = {
    models: registry.models.map((m) => ({
      id: m.id,
      provider: m.provider,
      egress_class: m.egressClass,
      context_limit: m.contextLimit,
      quality_window: m.qualityWindow,
      supports_reasoning: m.supportsReasoning,
      supports_prompt_cache: m.supportsPromptCache,
      pricing_per_1m_usd: { input: m.pricingPer1mUsd.input, cached_input: m.pricingPer1mUsd.cachedInput, output: m.pricingPer1mUsd.output },
      ...(m.supportsVision !== undefined ? { supports_vision: m.supportsVision } : {}),
      ...(m.capabilities ? { capabilities: { ...(m.capabilities.textInput !== undefined ? { text_input: m.capabilities.textInput } : {}), ...(m.capabilities.imageInput !== undefined ? { image_input: m.capabilities.imageInput } : {}), ...(m.capabilities.streaming !== undefined ? { streaming: m.capabilities.streaming } : {}), ...(m.capabilities.toolCalling !== undefined ? { tool_calling: m.capabilities.toolCalling } : {}) } } : {}),
      ...(m.api ? { api: m.api } : {}),
      ...(m.baseUrl ? { base_url: m.baseUrl } : {}),
      ...(m.apiKeyEnv ? { api_key_env: m.apiKeyEnv } : {}),
      ...(m.headers ? { headers: m.headers } : {}),
      ...(m.timeoutMs ? { timeout_ms: m.timeoutMs } : {}),
    })),
    routing: { main: registry.routing.main, branch: registry.routing.branch, stage_b: registry.routing.stageB, compaction: registry.routing.compaction },
    ...(registry.providers && registry.providers.length > 0
      ? {
          providers: registry.providers.map((p) => ({
            id: p.id,
            ...(p.api ? { api: p.api } : {}),
            ...(p.baseUrl ? { base_url: p.baseUrl } : {}),
            ...(p.apiKeyEnv ? { api_key_env: p.apiKeyEnv } : {}),
            ...(p.headers ? { headers: p.headers } : {}),
            ...(p.timeoutMs ? { timeout_ms: p.timeoutMs } : {}),
            ...(p.egressClass ? { egress_class: p.egressClass } : {}),
          })),
        }
      : {}),
  };
  writeFileSync(file, stringifyYaml(data), "utf8");
}

export interface ResolvedProviderConfig {
  api?: ProviderApi;
  baseUrl?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  egressClass?: EgressClass;
}

function inferProviderApi(providerId: string): ProviderApi | undefined {
  const id = providerId.toLowerCase();
  if (id === "local_mock" || id === "mock") return "mock";
  if (id === "local_ollama" || id === "ollama") return "ollama";
  if (id === "anthropic_api" || id === "anthropic") return "anthropic";
  if (id === "openai_api" || id === "openai" || id === "openai_compatible" || id === "vendor_api") return "openai";
  return undefined;
}

/**
 * Resolve the wire protocol and endpoint settings for a model: model-level
 * overrides win, then the matching `providers:` entry, then built-in inference
 * from the provider id.
 */
export function resolveProviderConfig(registry: ModelRegistryFile, entry: ModelEntry): ResolvedProviderConfig {
  const provider = registry.providers?.find((p) => p.id === entry.provider);
  const api = entry.api ?? provider?.api ?? inferProviderApi(entry.provider);
  const headers = provider?.headers || entry.headers ? { ...(provider?.headers ?? {}), ...(entry.headers ?? {}) } : undefined;
  const baseUrl = entry.baseUrl ?? provider?.baseUrl;
  const apiKeyEnv = entry.apiKeyEnv ?? provider?.apiKeyEnv;
  const timeoutMs = entry.timeoutMs ?? provider?.timeoutMs;
  return {
    ...(api ? { api } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(headers ? { headers } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(provider?.egressClass ? { egressClass: provider.egressClass } : {}),
  };
}

/** Candidate environment variables holding a provider credential (most specific first). */
export function providerCredentialEnvNames(providerId: string, apiKeyEnv?: string): string[] {
  const normalized = providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const names: string[] = [];
  if (apiKeyEnv) names.push(apiKeyEnv);
  names.push(`CAPSA_${normalized}_API_KEY`, `${normalized}_API_KEY`);
  return [...new Set(names)];
}

export function resolveModel(registry: ModelRegistryFile, id: string): ModelEntry | undefined {
  return registry.models.find((m) => m.id === id);
}

export function resolveRoleModel(registry: ModelRegistryFile, role: keyof ModelRouting): ModelEntry {
  const id = registry.routing[role];
  const entry = resolveModel(registry, id);
  if (!entry) throw new Error(`model '${id}' for role '${role}' is not in the registry`);
  return entry;
}

/** Effective window for headroom: min(effective_input_budget, quality_window). */
export function effectiveWindow(entry: ModelEntry): number {
  return Math.min(entry.contextLimit, entry.qualityWindow ?? entry.contextLimit);
}

export type ThinkingLevel = "off" | "low" | "medium" | "high";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high"];
export const DEFAULT_THINKING: ThinkingLevel = "medium";
export const THINKING_BUDGETS: Record<ThinkingLevel, number> = {
  off: 0,
  low: 2048,
  medium: 8192,
  high: 24576,
};

export function isThinkingLevel(v: string): v is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(v);
}

/** Reasoning token cap, clamped to the remaining single-turn output budget. */
export function resolveThinking(level: ThinkingLevel, remainingOutputBudget = Number.MAX_SAFE_INTEGER): number {
  return Math.max(0, Math.min(THINKING_BUDGETS[level], remainingOutputBudget));
}

export function nextThinking(level: ThinkingLevel): ThinkingLevel {
  const idx = THINKING_LEVELS.indexOf(level);
  return THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length]!;
}

export interface ModelSwitchInput {
  currentEgress: EgressClass;
  targetEgress: EgressClass;
  messages: TaintedMessage[];
  /** True when policy.yaml explicitly allows a user-confirmed exception. */
  policyAllowsException?: boolean;
}

export interface ModelSwitchVerdict {
  decision: "allow" | "ask" | "blocked";
  reason: string;
  /** Tainted/restricted history must be stripped before switching (if user confirms). */
  stripTainted: boolean;
  hint?: string;
}

/**
 * Egress safety on model switch (spec §9.2 rule 1 / §7.6 rule 4).
 * Never silently downgrades egress: tainted history crossing to a less capable
 * provider requires an explicit single ASK; after confirmation the tainted
 * messages are stripped.
 */
export function evaluateModelSwitch(input: ModelSwitchInput): ModelSwitchVerdict {
  const taint = maxTaintOf(input.messages.map((m) => m.taintLevel));
  if (isEgressAllowed(input.targetEgress, taint)) {
    return { decision: "allow", reason: `context taint '${taint}' fits egress '${input.targetEgress}'`, stripTainted: false };
  }
  if (input.targetEgress === "local") {
    return { decision: "allow", reason: "local egress accepts every taint level", stripTainted: false };
  }
  if (input.policyAllowsException) {
    return {
      decision: "ask",
      reason: `switching to '${input.targetEgress}' with tainted context '${taint}' requires explicit confirmation`,
      stripTainted: true,
      hint: "confirm to strip tainted blocks, or /rewind before switching",
    };
  }
  return {
    decision: "blocked",
    reason: `egress blocked: context taint '${taint}' cannot be sent to '${input.targetEgress}'`,
    stripTainted: false,
    hint: "use /rewind to a clean point, start a new session, or allow egress.exception in policy.yaml then confirm with ASK",
  };
}

/** Strip messages that exceed the target egress ceiling (used after an explicit ASK). */
export function stripTaintedForEgress(messages: TaintedMessage[], target: EgressClass): TaintedMessage[] {
  return messages.filter((m) => isEgressAllowed(target, m.taintLevel));
}
