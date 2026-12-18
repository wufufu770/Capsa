import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type EgressClass,
  maxTaint,
  parseProviderEgressLabel,
  type TaintLevel,
  taintFitsEgress,
} from "@capsa/shared-types";
import { parse as parseYaml } from "yaml";

export interface ModelCard {
  readonly id: string;
  readonly provider: string;
  readonly egressClass: EgressClass;
  readonly contextLimit: number;
  readonly qualityWindow: number;
  readonly supportsReasoning: boolean;
  readonly pricing: {
    readonly input: number;
    readonly cachedInput: number;
    readonly output: number;
  };
}

export interface ModelRouting {
  readonly main: string;
  readonly branch: string;
  readonly stage_b: string;
  readonly compaction: string;
}

export const BUILTIN_MODELS: readonly ModelCard[] = [
  {
    id: "claude-sonnet-4-6",
    provider: "anthropic_api",
    egressClass: "public_cloud",
    contextLimit: 200_000,
    qualityWindow: 160_000,
    supportsReasoning: true,
    pricing: { input: 3, cachedInput: 0.3, output: 15 },
  },
  {
    id: "qwen2.5-coder-32b-local",
    provider: "local_ollama",
    egressClass: "local",
    contextLimit: 131_072,
    qualityWindow: 65_536,
    supportsReasoning: false,
    pricing: { input: 0, cachedInput: 0, output: 0 },
  },
];

const DEFAULT_ROUTING: ModelRouting = {
  main: "claude-sonnet-4-6",
  branch: "claude-sonnet-4-6",
  stage_b: "claude-sonnet-4-6",
  compaction: "claude-sonnet-4-6",
};

export interface Registry {
  readonly models: readonly ModelCard[];
  readonly routing: ModelRouting;
}

export function loadRegistry(configDir: string): Registry {
  const path = join(configDir, "models.yaml");
  if (!existsSync(path)) return { models: BUILTIN_MODELS, routing: DEFAULT_ROUTING };
  const parsed = parseYaml(readFileSync(path, "utf8")) as {
    models?: unknown;
    routing?: unknown;
  };
  const extra = Array.isArray(parsed.models) ? parsed.models.map(readCard).filter(isCard) : [];
  const byId = new Map<string, ModelCard>();
  for (const model of BUILTIN_MODELS) byId.set(model.id, model);
  for (const model of extra) byId.set(model.id, model);
  return { models: [...byId.values()], routing: readRouting(parsed.routing) };
}

export interface ContextSlice {
  readonly id: string;
  readonly taintLevel: TaintLevel;
  readonly content: string;
}

export type ModelSwitch =
  | {
      readonly ok: true;
      readonly model: ModelCard;
      readonly cacheReset: true;
      readonly messages: readonly ContextSlice[];
      readonly stripped: number;
    }
  | {
      readonly ok: false;
      readonly reason: "unknown_model" | "taint_blocked";
      readonly needsAsk: boolean;
    };

/**
 * Cross-provider switches that would raise egress above the context taint are blocked
 * until the caller confirms and restricted slices are removed.
 */
export function switchModel(input: {
  modelId: string;
  registry: readonly ModelCard[];
  contextTaint: TaintLevel;
  messages: readonly ContextSlice[];
  confirmAsk: boolean;
}): ModelSwitch {
  const model = input.registry.find((item) => item.id === input.modelId);
  if (!model) return { ok: false, reason: "unknown_model", needsAsk: false };
  if (taintFitsEgress(input.contextTaint, model.egressClass)) {
    return { ok: true, model, cacheReset: true, messages: input.messages, stripped: 0 };
  }
  if (!input.confirmAsk) return { ok: false, reason: "taint_blocked", needsAsk: true };
  const kept = input.messages.filter((message) =>
    taintFitsEgress(message.taintLevel, model.egressClass),
  );
  const stripped = input.messages.length - kept.length;
  const remaining = maxTaint(kept.map((message) => message.taintLevel));
  if (!taintFitsEgress(remaining, model.egressClass)) {
    return { ok: false, reason: "taint_blocked", needsAsk: true };
  }
  return { ok: true, model, cacheReset: true, messages: kept, stripped };
}

function readRouting(value: unknown): ModelRouting {
  if (typeof value !== "object" || value === null) return DEFAULT_ROUTING;
  const record = value as Record<string, unknown>;
  return {
    main: stringOr(record.main, DEFAULT_ROUTING.main),
    branch: stringOr(record.branch, DEFAULT_ROUTING.branch),
    stage_b: stringOr(record.stage_b, DEFAULT_ROUTING.stage_b),
    compaction: stringOr(record.compaction, DEFAULT_ROUTING.compaction),
  };
}

function readCard(value: unknown): ModelCard | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.provider !== "string") return undefined;
  if (typeof record.egress_class !== "string") return undefined;
  let egressClass: EgressClass;
  try {
    egressClass = parseProviderEgressLabel(record.egress_class);
  } catch {
    return undefined;
  }
  const pricing = record.pricing_per_1m_usd as Record<string, unknown> | undefined;
  return {
    id: record.id,
    provider: record.provider,
    egressClass,
    contextLimit: numberOr(record.context_limit, 128_000),
    qualityWindow: numberOr(record.quality_window, numberOr(record.context_limit, 128_000)),
    supportsReasoning: record.supports_reasoning === true,
    pricing: {
      input: numberOr(pricing?.input, 0),
      cachedInput: numberOr(pricing?.cached_input, 0),
      output: numberOr(pricing?.output, 0),
    },
  };
}

function isCard(value: ModelCard | undefined): value is ModelCard {
  return value !== undefined;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
