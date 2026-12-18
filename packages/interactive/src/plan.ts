import { planSandboxMount } from "@capsa/gateway";
import type { ExecutionMode, ToolDefinition } from "@capsa/shared-types";

export interface ModeTransition {
  readonly mode: ExecutionMode;
  readonly confirmed: boolean;
  readonly error?: string;
}

/** Plan can be entered freely. Exec after Plan requires an explicit confirmation. */
export function transitionMode(
  current: ExecutionMode,
  target: ExecutionMode,
  confirmed: boolean,
): ModeTransition {
  if (target === "plan" || current === target) return { mode: target, confirmed: true };
  if (!confirmed) {
    return {
      mode: current,
      confirmed: false,
      error: "Exec mode needs an explicit confirmation.",
    };
  }
  return { mode: "exec", confirmed: true };
}

export function sandboxForMode(mode: ExecutionMode): { mode: ExecutionMode; readOnly: boolean } {
  return planSandboxMount(mode);
}

export function toolsForMode(
  tools: readonly ToolDefinition[],
  mode: ExecutionMode,
): ToolDefinition[] {
  if (mode === "exec") return [...tools];
  return tools.filter((tool) => tool.allowedInPlanMode);
}
