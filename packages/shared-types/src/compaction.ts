import { estimateTokens } from "./channels.js";
import { inheritContextTaint } from "./taint.js";
import type { TaintLevel, TrustClass } from "./unions.js";

export type ReinjectionGroup = "l0" | "constraint" | "branch" | "decision" | "fact";

export interface ReinjectionItem {
  readonly id: string;
  readonly group: ReinjectionGroup;
  readonly text: string;
  readonly trustClass: TrustClass;
  readonly kind: string;
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
}

export interface CompactionTurn {
  readonly id: string;
  readonly content: string;
  readonly finalized: boolean;
  readonly trustClass: TrustClass;
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
}

export interface CompactionResult {
  readonly budgetTokens: number;
  readonly reinjectedTokens: number;
  readonly kept: readonly ReinjectionItem[];
  readonly dropped: readonly { readonly id: string; readonly reason: "budget" | "fact_cap" }[];
  readonly thinkingStripped: number;
  readonly summaryText: string;
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
  readonly withinBudget: boolean;
}

const GROUP_PRIORITY: Readonly<Record<ReinjectionGroup, number>> = {
  l0: 1,
  constraint: 2,
  branch: 3,
  decision: 4,
  fact: 5,
};

const FACT_TOKEN_CAP = 2_000;

/** Hard cap from §4.8: `min(10% × window, 8K)`. */
export function reinjectionBudget(windowTokens: number): number {
  const window = Math.max(0, Math.floor(windowTokens));
  return Math.min(Math.floor(window * 0.1), 8_000);
}

export function budgetBand(used: number): "green" | "yellow" | "orange" | "red" {
  if (used < 0.6) return "green";
  if (used < 0.7) return "yellow";
  if (used < 0.8) return "orange";
  return "red";
}

export function compactionWouldRetrigger(reinjectedTokens: number, windowTokens: number): boolean {
  if (windowTokens <= 0) return false;
  return reinjectedTokens / windowTokens >= 0.7;
}

export function stripThinkingBlocks(text: string): { text: string; stripped: boolean } {
  if (!text.includes("<thinking>")) return { text, stripped: false };
  return {
    text: text.replace(/<thinking>[\s\S]*?<\/thinking>/g, "").trim(),
    stripped: true,
  };
}

function isMandatory(group: ReinjectionGroup): boolean {
  return group === "l0" || group === "constraint";
}

/**
 * Zero-model reinjection. L0 and active constraints are kept.
 * Lower-priority items stop at the hard budget, and facts also stop at 2K tokens.
 * Finished thinking text is removed. Taint is the max across kept items and dropped turns.
 */
export function compactContext(input: {
  windowTokens: number;
  items: readonly ReinjectionItem[];
  turns: readonly CompactionTurn[];
}): CompactionResult {
  const budgetTokens = reinjectionBudget(input.windowTokens);
  let thinkingStripped = 0;
  const cleaned: ReinjectionItem[] = input.items.map((item) => {
    const stripped = stripThinkingBlocks(item.text);
    if (stripped.stripped) thinkingStripped += 1;
    return stripped.text === item.text ? item : { ...item, text: stripped.text };
  });
  for (const turn of input.turns) {
    if (!turn.finalized) continue;
    if (stripThinkingBlocks(turn.content).stripped) thinkingStripped += 1;
  }
  const sorted = [...cleaned].sort((left, right) => {
    const priority = GROUP_PRIORITY[left.group] - GROUP_PRIORITY[right.group];
    if (priority !== 0) return priority;
    return left.id.localeCompare(right.id);
  });
  const kept: ReinjectionItem[] = [];
  const dropped: { id: string; reason: "budget" | "fact_cap" }[] = [];
  let tokens = 0;
  let factTokens = 0;
  for (const item of sorted) {
    const cost = estimateTokens(item.text);
    if (isMandatory(item.group)) {
      kept.push(item);
      tokens += cost;
      continue;
    }
    if (item.group === "fact" && factTokens + cost > FACT_TOKEN_CAP) {
      dropped.push({ id: item.id, reason: "fact_cap" });
      continue;
    }
    if (tokens + cost > budgetTokens) {
      dropped.push({ id: item.id, reason: "budget" });
      continue;
    }
    if (item.group === "fact") factTokens += cost;
    tokens += cost;
    kept.push(item);
  }
  const inherited = inheritContextTaint([
    ...kept.map((item) => ({
      id: item.id,
      taintLevel: item.taintLevel,
      taintSources: item.taintSources,
    })),
    ...input.turns.map((turn) => ({
      id: turn.id,
      taintLevel: turn.taintLevel,
      taintSources: turn.taintSources,
    })),
  ]);
  const summaryText = kept.map((item) => `[${item.group}] ${item.text}`).join("\n");
  return {
    budgetTokens,
    reinjectedTokens: tokens,
    kept,
    dropped,
    thinkingStripped,
    summaryText,
    taintLevel: inherited.taintLevel,
    taintSources: inherited.taintSources,
    withinBudget: tokens <= budgetTokens,
  };
}
