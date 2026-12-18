export const THINKING_LEVELS = ["off", "low", "medium", "high"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Reasoning-token ceilings from §9.3. `high` is also capped by the remaining output budget. */
export const THINKING_TOKEN_BUDGET: Readonly<Record<ThinkingLevel, number>> = {
  off: 0,
  low: 2_048,
  medium: 8_192,
  high: 24_576,
};

export function reasoningBudget(
  level: ThinkingLevel,
  remainingOutputTokens = Number.POSITIVE_INFINITY,
): number {
  return Math.min(THINKING_TOKEN_BUDGET[level], Math.max(0, remainingOutputTokens));
}

export function cycleThinking(level: ThinkingLevel): ThinkingLevel {
  const index = THINKING_LEVELS.indexOf(level);
  return THINKING_LEVELS[(index + 1) % THINKING_LEVELS.length] ?? "medium";
}

export interface ContextTurn {
  readonly role: string;
  readonly content: string;
  readonly reasoning?: string;
  readonly reasoningTokens?: number;
  readonly finalized: boolean;
}

/** Drop finished reasoning text before compaction. Usage totals stay on the stored rows. */
export function stripReasoningForCompaction(turns: readonly ContextTurn[]): ContextTurn[] {
  return turns.map((turn) => {
    if (!turn.finalized) return turn;
    const content = turn.content.replace(/<thinking>[\s\S]*?<\/thinking>/g, "").trim();
    return { role: turn.role, content, finalized: true };
  });
}

export function sumReasoningTokens(turns: readonly ContextTurn[]): number {
  return turns.reduce((total, turn) => total + (turn.reasoningTokens ?? 0), 0);
}
