import { coreTokenCount, resolveCapsuleBudget } from "./capsule.js";
import {
  type CapsuleDecision,
  type CollaborationConfig,
  type DelegateRequest,
  EXPLORATION_TOKEN_CAP,
  EXPLORATION_WINDOW_RATIO,
  STAGE_B_RATIO,
} from "./types.js";

export interface GateInput {
  readonly config: CollaborationConfig;
  readonly requester: "main" | "branch";
  readonly delegate: DelegateRequest;
  readonly explorationTokens: number;
  readonly window: number;
  readonly l0: string;
  readonly decisions: readonly CapsuleDecision[];
  readonly expandedFiles: number;
  readonly readSetDenied: boolean;
  readonly userDelegationIntent: boolean;
  readonly taskTokensRemaining: number;
  readonly spawnTokensSpent: number;
  readonly taskTokenBudget: number;
  readonly liveBranches: number;
  readonly spawnsUsed: number;
  readonly breakerTripped: boolean;
}

export interface GateAllow {
  readonly ok: true;
  readonly capsuleBudget: number;
  readonly branchBudget: number;
  readonly stageBReserve: number;
}

export interface GateDeny {
  readonly ok: false;
  readonly reason: string;
  readonly message: string;
}

export function explorationTrigger(window: number): number {
  return Math.min(EXPLORATION_WINDOW_RATIO * window, EXPLORATION_TOKEN_CAP);
}

export function evaluateGate(input: GateInput): GateAllow | GateDeny {
  if (!input.config.enabled) {
    return { ok: false, reason: "collaboration_disabled", message: "Fork-join is not loaded." };
  }
  if (input.requester !== "main" || input.config.maxDelegationDepth !== 0) {
    return { ok: false, reason: "not_main", message: "Only the main agent can delegate." };
  }
  if (input.breakerTripped) {
    return { ok: false, reason: "breaker", message: "The delegation breaker is open." };
  }
  if (input.delegate.writeSet.length > 0) {
    return {
      ok: false,
      reason: "write_set_not_empty",
      message: "A read-only branch requires an empty write set.",
    };
  }
  if (input.readSetDenied || input.expandedFiles === 0) {
    return {
      ok: false,
      reason: input.readSetDenied ? "read_set_denied" : "read_set_empty",
      message: "read_set is empty or hits a denied path.",
    };
  }
  const triggered =
    input.userDelegationIntent || input.explorationTokens >= explorationTrigger(input.window);
  if (!triggered) {
    return {
      ok: false,
      reason: "trigger_not_met",
      message: "The read set is below the delegation threshold.",
    };
  }
  const capsuleBudget = resolveCapsuleBudget(input.delegate.capsuleBudgetTokens, input.window);
  const core = coreTokenCount({
    l0: input.l0,
    decisions: input.decisions.filter((item) => item.status === "active"),
    delegate: input.delegate,
  });
  if (core > 0.7 * capsuleBudget) {
    return {
      ok: false,
      reason: "core_exceeds_budget",
      message: "核心指令/brief 过大，请收窄子任务",
    };
  }
  const stageBReserve = Math.max(1, Math.floor(input.taskTokenBudget * STAGE_B_RATIO));
  const spawnCap = Math.floor(input.config.spawnTokenBudgetRatio * input.taskTokenBudget);
  const requested = input.delegate.budgetTokens ?? Math.min(60_000, spawnCap);
  const branchBudget = Math.max(0, Math.min(requested, spawnCap - input.spawnTokensSpent));
  if (branchBudget <= 0 || input.spawnTokensSpent + branchBudget > spawnCap) {
    return { ok: false, reason: "budget", message: "The spawn token budget is exhausted." };
  }
  if (input.taskTokensRemaining < branchBudget + stageBReserve) {
    return {
      ok: false,
      reason: "budget",
      message: "The task token budget cannot cover the branch.",
    };
  }
  if (input.spawnsUsed >= input.config.maxSpawnsPerTask) {
    return { ok: false, reason: "spawn_budget", message: "The spawn budget is exhausted." };
  }
  // Main occupies one slot. One more branch must still fit under max_live_agents.
  if (input.liveBranches + 1 >= input.config.maxLiveAgents) {
    return { ok: false, reason: "slot_exhausted", message: "No concurrent slot is free." };
  }
  return { ok: true, capsuleBudget, branchBudget, stageBReserve };
}
