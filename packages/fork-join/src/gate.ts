import type { DelegateArgs } from "./capsule.ts";
import { CORE_RATIO_LIMIT, maxCapsuleBudget } from "./capsule.ts";
import { clampMaxLiveAgents, isValidTokenCount } from "@capsa/shared-types";

/**
 * Delegation Gate (spec §3.3). Fully deterministic; no model calls.
 *
 * V0.1b rule:
 *  - trigger  : E >= min(0.25 * window, 32768) OR explicit user delegation intent
 *  - required : core <= 0.70 * capsule_budget, write_set empty, read_set non-empty
 *               and valid, budget sufficient, spawn budget + free slot available,
 *               breaker not tripped, caller is Main (max_delegation_depth = 0)
 */
export interface DelegationGateInput {
  delegate: DelegateArgs;
  /** Expanded read_set files, already filtered by deny/restricted. */
  expandedFiles: { path: string; tokenEstimate: number }[];
  /** Expansion rejection from readset expansion (if any). */
  expansionError?: { code: string; reason: string };
  /** Main's effective window. */
  window: number;
  /** Branch effective window (for capsule budget cap); defaults to window. */
  branchWindow?: number;
  /** Non-truncatable core token estimate (L0 + D + L2). */
  capsuleCoreTokens: number;
  /** Requested capsule budget in tokens (default 12K). */
  capsuleBudgetTokens?: number;
  /** Task remaining token budget. */
  budgetRemainingTokens: number;
  /** Tokens requested for the branch itself. */
  branchBudgetTokens: number;
  /** Estimated independent Stage B reconciliation budget. */
  stageBBudgetTokens?: number;
  spawnsUsed: number;
  maxSpawnsPerTask: number;
  /** Live agents INCLUDING Main. */
  liveAgents: number;
  maxLiveAgents: number;
  breakerTripped: boolean;
  userDelegationIntent?: boolean;
  callerRole?: "main" | "worker" | "reviewer";
  /** Optional override of trigger threshold floor (tests). */
  minExplorationTokens?: number;
}

export interface DelegationGateVerdict {
  allowed: boolean;
  code: "allowed" | string;
  reason: string;
  /** E: effective exploration tokens (capped at 2 * window). */
  explorationTokens: number;
  triggerMet: boolean;
  capsuleBudget: number;
  capsuleCoreTokens: number;
  readSetFiles: number;
}

export const MAX_EXPLORATION_CAP = 32_768;

export function evaluateDelegationGate(input: DelegationGateInput): DelegationGateVerdict {
  const branchWindow = input.branchWindow ?? input.window;
  const maxBudget = maxCapsuleBudget(branchWindow);
  const requestedBudget = input.capsuleBudgetTokens ?? input.delegate.capsuleBudgetTokens ?? 12_000;
  const capsuleBudget = Math.min(requestedBudget, maxBudget);
  const rawE = input.expandedFiles.reduce((sum, f) => sum + Math.max(0, f.tokenEstimate), 0);
  const explorationTokens = Math.min(rawE, 2 * input.window);
  const threshold = input.minExplorationTokens ?? Math.min(0.25 * input.window, MAX_EXPLORATION_CAP);
  const triggerMet = input.userDelegationIntent === true || explorationTokens >= threshold;

  const base = {
    explorationTokens,
    triggerMet,
    capsuleBudget,
    capsuleCoreTokens: input.capsuleCoreTokens,
    readSetFiles: input.expandedFiles.length,
  };
  const deny = (code: string, reason: string): DelegationGateVerdict => ({ allowed: false, code, reason, ...base });

  if ((input.callerRole ?? "main") !== "main") {
    return deny("delegation_depth_exceeded", "subagents cannot delegate (max_delegation_depth = 0)");
  }
  if (input.breakerTripped) {
    return deny("circuit_breaker_tripped", "delegation circuit breaker is tripped for this task");
  }
  if (input.delegate.writeSet.length > 0) {
    return deny("write_set_not_allowed", "V0.1b read-only branches require an empty write_set");
  }
  if (input.expansionError) {
    return deny(input.expansionError.code, input.expansionError.reason);
  }
  if (input.expandedFiles.length === 0) {
    return deny("read_set_empty", "read_set expanded to zero files");
  }
  if (requestedBudget > maxBudget) {
    return deny("capsule_budget_exceeded", `capsule_budget_tokens ${requestedBudget} exceeds limit ${maxBudget} = min(24K, 10% of branch window)`);
  }
  if (input.capsuleCoreTokens > CORE_RATIO_LIMIT * capsuleBudget) {
    return deny(
      "capsule_core_too_large",
      `core instructions/brief (${input.capsuleCoreTokens} tok) exceed 70% of capsule budget (${capsuleBudget} tok); narrow the subtask`,
    );
  }
  if (!triggerMet) {
    return deny(
      "delegation_threshold_not_met",
      `exploration ${explorationTokens} tok < threshold ${Math.floor(threshold)} tok and no explicit user delegation intent`,
    );
  }
  if (!isValidTokenCount(input.branchBudgetTokens) || (input.stageBBudgetTokens !== undefined && !isValidTokenCount(input.stageBBudgetTokens))) {
    return deny("budget_invalid", "branch/stage B budget must be a non-negative safe integer token count");
  }
  if (input.budgetRemainingTokens !== Number.POSITIVE_INFINITY && !isValidTokenCount(input.budgetRemainingTokens)) {
    return deny("budget_invalid", "task remaining budget " + String(input.budgetRemainingTokens) + " is not a valid token count");
  }
  const stageB = input.stageBBudgetTokens ?? Math.ceil(input.branchBudgetTokens * 0.08);
  if (input.budgetRemainingTokens < input.branchBudgetTokens + stageB) {
    return deny(
      "budget_insufficient",
      `remaining budget ${input.budgetRemainingTokens} < branch ${input.branchBudgetTokens} + stage B ${stageB}`,
    );
  }
  if (input.spawnsUsed >= input.maxSpawnsPerTask) {
    return deny("spawn_budget_exhausted", `spawn budget exhausted (${input.spawnsUsed}/${input.maxSpawnsPerTask})`);
  }
  // Defense in depth: even if a caller passes an unclamped limit, the gate
  // never admits more than the hard limit of 3 live agents (Main included).
  const maxLiveAgents = clampMaxLiveAgents(input.maxLiveAgents, "delegation gate").value;
  if (input.liveAgents >= maxLiveAgents) {
    return deny("no_free_slot", `all ${maxLiveAgents} concurrent agent slots are in use`);
  }
  return {
    allowed: true,
    code: "allowed",
    reason: input.userDelegationIntent ? "explicit user delegation intent" : `exploration ${explorationTokens} tok >= threshold ${Math.floor(threshold)} tok`,
    ...base,
  };
}
