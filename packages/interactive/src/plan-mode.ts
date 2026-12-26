import type { ToolDefinition } from "@capsa/shared-types";

/**
 * Plan Mode (spec §9.6): OS/policy enforced read-only planning.
 *
 * Entering PLAN is not a prompt hint: the Tool Gateway rejects every tool with
 * `allowedInPlanMode === false` and the sandbox is mounted read-only. Exiting
 * requires the user's explicit confirmation of the Plan Artifact.
 */
export type ExecutionMode = "plan" | "exec";

export interface PlanStep {
  title: string;
  details?: string;
  files?: string[];
}

export interface PlanArtifact {
  kind: "plan";
  objective: string;
  affectedFiles: string[];
  steps: PlanStep[];
  risks: string[];
  createdAt: string;
  confirmed: boolean;
}

export class PlanModeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "PlanModeError";
    this.code = code;
  }
}

export class PlanModeController {
  private mode: ExecutionMode;

  constructor(initial: ExecutionMode = "exec") {
    this.mode = initial;
  }

  get current(): ExecutionMode {
    return this.mode;
  }

  get isPlan(): boolean {
    return this.mode === "plan";
  }

  enter(): ExecutionMode {
    this.mode = "plan";
    return this.mode;
  }

  exit(): ExecutionMode {
    this.mode = "exec";
    return this.mode;
  }

  toggle(): ExecutionMode {
    this.mode = this.mode === "plan" ? "exec" : "plan";
    return this.mode;
  }

  /** True when a tool may run in the current mode. */
  toolAllowed(tool: Pick<ToolDefinition, "name" | "allowedInPlanMode">): boolean {
    return this.mode === "exec" || tool.allowedInPlanMode;
  }

  assertToolAllowed(tool: Pick<ToolDefinition, "name" | "allowedInPlanMode">): void {
    if (!this.toolAllowed(tool)) {
      throw new PlanModeError("plan_mode_read_only", `tool '${tool.name}' is denied in PLAN mode (read-only)`);
    }
  }

  buildPlanArtifact(input: { objective: string; affectedFiles?: string[]; steps: PlanStep[]; risks?: string[]; now?: () => string }): PlanArtifact {
    if (!input.objective.trim()) throw new PlanModeError("invalid_plan", "plan objective is required");
    if (input.steps.length === 0) throw new PlanModeError("invalid_plan", "plan needs at least one step");
    return {
      kind: "plan",
      objective: input.objective.trim(),
      affectedFiles: [...new Set(input.affectedFiles ?? [])].sort(),
      steps: input.steps.map((s) => ({ ...s, files: s.files ? [...new Set(s.files)].sort() : undefined })),
      risks: [...(input.risks ?? [])],
      createdAt: (input.now ?? (() => new Date().toISOString()))(),
      confirmed: false,
    };
  }

  /** User confirmed the plan artifact: switch to EXEC. Every write still goes through normal policy + checkpoints. */
  confirmPlan(plan: PlanArtifact): PlanArtifact {
    if (plan.kind !== "plan") throw new PlanModeError("invalid_plan", "not a plan artifact");
    this.mode = "exec";
    return { ...plan, confirmed: true };
  }

  renderPlanCard(plan: PlanArtifact): string {
    const lines: string[] = [];
    lines.push(`[PLAN] ${plan.objective}`);
    if (plan.affectedFiles.length > 0) lines.push(`files: ${plan.affectedFiles.join(", ")}`);
    plan.steps.forEach((s, i) => {
      lines.push(`${i + 1}. ${s.title}${s.details ? ` — ${s.details}` : ""}`);
      if (s.files && s.files.length > 0) lines.push(`   files: ${s.files.join(", ")}`);
    });
    if (plan.risks.length > 0) lines.push(`risks: ${plan.risks.join("; ")}`);
    lines.push(plan.confirmed ? "status: confirmed (EXEC)" : "status: awaiting confirmation");
    return lines.join("\n");
  }
}
