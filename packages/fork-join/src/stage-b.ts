import {
  assemblePrompt,
  estimateTokens,
  type PromptBlock,
  sanitizeUntrusted,
} from "@capsa/shared-types";
import { parseStageBOutput } from "./schema.js";
import {
  type HandoffClaim,
  type RuleDecision,
  STAGE_B_HANDOFF_CAP,
  STAGE_B_INPUT_CAP,
  STAGE_B_RATIO,
  STAGE_B_RATIO_CAP,
  type StageBModel,
} from "./types.js";

export function stageBBudget(mainBudgetTokens: number, ratio = STAGE_B_RATIO): number {
  const capped = Math.min(Math.max(ratio, 0), STAGE_B_RATIO_CAP);
  return Math.max(0, Math.floor(mainBudgetTokens * capped));
}

/** §5.8: median above 15% or P90 above 25% is over the control-plane budget. */
export function controlPlaneExceeded(medianShare: number, p90Share: number): boolean {
  return medianShare > 0.15 || p90Share > 0.25;
}

/** Degradation order once the budget is exceeded: spot check, then pending, then breaker. */
export function controlPlaneStep(
  exceeded: boolean,
  step: number,
): "ok" | "stop_spot_check" | "defer_pending" | "trip_breaker" {
  if (!exceeded || step <= 0) return "ok";
  if (step === 1) return "stop_spot_check";
  if (step === 2) return "defer_pending";
  return "trip_breaker";
}

export interface StageBOutcome {
  readonly calledModel: boolean;
  readonly blockedLaundering: boolean;
  readonly decisions: readonly { claimId: string; action: string; rationale: string }[];
  readonly promptTokens: number;
}

export async function adjudicatePending(input: {
  readonly model: StageBModel | null;
  readonly l0: string;
  readonly decisions: readonly string[];
  readonly facts: readonly string[];
  readonly pending: readonly HandoffClaim[];
  readonly rules: readonly RuleDecision[];
  readonly summary: string;
  readonly budgetTokens: number;
}): Promise<StageBOutcome> {
  if (input.pending.length === 0 || input.model === null) {
    return { calledModel: false, blockedLaundering: false, decisions: [], promptTokens: 0 };
  }
  const view = handoffView(input.summary, input.pending);
  const blocks: PromptBlock[] = [
    { id: "l0", trustClass: "L0", origin: "user", kind: "instruction", text: input.l0 },
    {
      id: "d",
      trustClass: "D",
      origin: "ledger",
      kind: "constraint",
      text: input.decisions.join("\n"),
    },
    ...input.facts.slice(0, 8).map((fact, index) => ({
      id: `fact_${index}`,
      trustClass: "F" as const,
      origin: "ledger",
      kind: "observation",
      text: fact,
    })),
    { id: "handoff", trustClass: "L3", origin: "handoff", kind: "handoff", text: view },
  ];
  let prompt = assemblePrompt(blocks);
  if (estimateTokens(prompt.text) > STAGE_B_INPUT_CAP) {
    const trimmed = blocks.filter((block) => block.trustClass !== "F");
    prompt = assemblePrompt(trimmed);
  }
  const promptTokens = estimateTokens(prompt.text);
  if (promptTokens > input.budgetTokens || promptTokens > STAGE_B_INPUT_CAP) {
    return { calledModel: false, blockedLaundering: false, decisions: [], promptTokens };
  }
  const raw = await input.model.complete({ prompt: prompt.text, tool: "reconcile" });
  const parsed = parseStageBOutput(raw);
  if (!parsed.ok) {
    return { calledModel: true, blockedLaundering: true, decisions: [], promptTokens };
  }
  return { calledModel: true, blockedLaundering: false, decisions: parsed.decisions, promptTokens };
}

function handoffView(summary: string, claims: readonly HandoffClaim[]): string {
  const lines = [`summary: ${clip(summary, 300)}`];
  for (const claim of claims) {
    lines.push(`${claim.claimId}: ${clip(claim.statement, 300)}`);
    if (estimateTokens(lines.join("\n")) > STAGE_B_HANDOFF_CAP) {
      lines.pop();
      break;
    }
  }
  return lines.join("\n");
}

function clip(text: string, maxChars: number): string {
  return sanitizeUntrusted(text).slice(0, maxChars);
}
