import { estimateImageTokens, messageImageParts, type ContextBreakdown, type TaintedMessage, type ToolDefinition } from "@capsa/shared-types";
import { estimateTokens } from "./headroom.ts";

export interface ContextBuildInput {
  systemPrompt: string;
  tools: readonly Pick<ToolDefinition, "name" | "description" | "jsonSchema">[];
  messages: readonly TaintedMessage[];
  /** Optional text of the Skill index already embedded inside systemPrompt (for breakdown attribution without double-counting). */
  skillIndexText?: string;
  /** Optional text of the Ledger / Anchor section already embedded inside systemPrompt (for breakdown attribution without double-counting). */
  ledgerText?: string;
  /** Optional extra text (e.g. pending input or focus hint). */
  extraText?: string;
}

export interface BuiltContext {
  systemPrompt: string;
  tools: readonly Pick<ToolDefinition, "name" | "description" | "jsonSchema">[];
  messages: readonly TaintedMessage[];
  breakdown: ContextBreakdown;
  totalTokens: number;
}

/** Estimate tokens consumed by tool schemas sent to the model. */
export function estimateToolSchemasTokens(
  tools: readonly Pick<ToolDefinition, "name" | "description" | "jsonSchema">[],
): number {
  let sum = 0;
  for (const t of tools) {
    sum += estimateTokens(t.name) + estimateTokens(t.description) + estimateTokens(JSON.stringify(t.jsonSchema ?? {}));
  }
  return sum;
}

/** Estimate tokens consumed by conversation messages (text + structured toolCalls + image parts). */
export function estimateMessagesTokensDetailed(messages: readonly TaintedMessage[]): {
  textTokens: number;
  imageTokens: number;
  hasImageEstimates: boolean;
} {
  let textTokens = 0;
  let imageTokens = 0;
  let hasImageEstimates = false;
  for (const m of messages) {
    textTokens += estimateTokens(m.content);
    if (m.toolCalls && m.toolCalls.length > 0) {
      textTokens += estimateTokens(JSON.stringify(m.toolCalls));
    }
    for (const part of messageImageParts(m)) {
      const est = estimateImageTokens(part);
      imageTokens += est.tokens;
      hasImageEstimates = true;
    }
  }
  return { textTokens, imageTokens, hasImageEstimates };
}

/** Estimate tokens consumed by conversation messages (including structured toolCalls & images). */
export function estimateMessagesTokens(messages: readonly TaintedMessage[]): number {
  const d = estimateMessagesTokensDetailed(messages);
  return d.textTokens + d.imageTokens;
}

/**
 * Unified Context Builder shared by Main loop, Branch loop, Compaction and the /context panel.
 * Computes exact per-section token estimates without double-counting embedded sections.
 */
export function buildContextSnapshot(input: ContextBuildInput): BuiltContext {
  const fullSystemTokens = estimateTokens(input.systemPrompt);
  const rawSkillTokens = input.skillIndexText ? estimateTokens(input.skillIndexText) : 0;
  const rawLedgerTokens = input.ledgerText ? estimateTokens(input.ledgerText) : 0;
  // Cap attributed subsections so systemPrompt + skillIndex + ledger === fullSystemTokens.
  const skillIndex = Math.min(rawSkillTokens, fullSystemTokens);
  const ledger = Math.min(rawLedgerTokens, Math.max(0, fullSystemTokens - skillIndex));
  const systemPrompt = Math.max(0, fullSystemTokens - skillIndex - ledger);

  const toolSchemas = estimateToolSchemasTokens(input.tools);
  const msgDetail = estimateMessagesTokensDetailed(input.messages);
  const messages = msgDetail.textTokens;
  const images = msgDetail.imageTokens;
  const extra = input.extraText ? estimateTokens(input.extraText) : 0;
  const total = systemPrompt + skillIndex + ledger + toolSchemas + messages + images + extra;

  const breakdown: ContextBreakdown = {
    systemPrompt,
    toolSchemas,
    skillIndex,
    ledger,
    messages,
    ...(images > 0 ? { images, estimated: msgDetail.hasImageEstimates } : {}),
    extra,
    total,
  };

  return {
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    messages: input.messages,
    breakdown,
    totalTokens: total,
  };
}

/** Format a compact multi-line breakdown for the /context panel. */
export function formatContextBreakdown(breakdown: ContextBreakdown, window: number): string[] {
  const pct = window > 0 ? ((breakdown.total / window) * 100).toFixed(1) : "100.0";
  return [
    `context breakdown: ${breakdown.total} / ${window} tokens (${pct}%)`,
    `  system: ${breakdown.systemPrompt} · tools: ${breakdown.toolSchemas} · skills: ${breakdown.skillIndex} · ledger: ${breakdown.ledger} · messages: ${breakdown.messages}${breakdown.images && breakdown.images > 0 ? ` · images: ${breakdown.images}${breakdown.estimated ? " (est)" : ""}` : ""}${breakdown.extra > 0 ? ` · extra: ${breakdown.extra}` : ""}`,
  ];
}
