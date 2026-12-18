import { CapsaError } from "@capsa/shared-types";
import { type CollaborationConfig, DEFAULT_BREAKER, DEFAULT_COLLABORATION } from "./types.js";

export function collaborationConfig(
  overrides: Partial<CollaborationConfig> = {},
): CollaborationConfig {
  const config: CollaborationConfig = {
    enabled: overrides.enabled ?? DEFAULT_COLLABORATION.enabled,
    maxLiveAgents: overrides.maxLiveAgents ?? DEFAULT_COLLABORATION.maxLiveAgents,
    maxSpawnsPerTask: overrides.maxSpawnsPerTask ?? DEFAULT_COLLABORATION.maxSpawnsPerTask,
    spawnTokenBudgetRatio:
      overrides.spawnTokenBudgetRatio ?? DEFAULT_COLLABORATION.spawnTokenBudgetRatio,
    maxDelegationDepth: overrides.maxDelegationDepth ?? DEFAULT_COLLABORATION.maxDelegationDepth,
    consecutiveRejects: overrides.consecutiveRejects ?? DEFAULT_BREAKER.consecutiveRejects,
    consecutiveRebases: overrides.consecutiveRebases ?? DEFAULT_BREAKER.consecutiveRebases,
  };
  if (config.consecutiveRejects >= config.maxSpawnsPerTask) {
    throw new CapsaError("CONFIG", "consecutive_rejects must be lower than max_spawns_per_task.");
  }
  if (config.maxDelegationDepth !== 0) {
    throw new CapsaError("CONFIG", "max_delegation_depth is 0. A branch cannot delegate.");
  }
  if (config.maxLiveAgents < 1) {
    throw new CapsaError("CONFIG", "max_live_agents must keep room for the main agent.");
  }
  return config;
}
