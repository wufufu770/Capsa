import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PolicyRequest, PolicyVerdict, ResolvedPolicy } from "@capsa/shared-types";
import { resolvePolicy, type PolicyInputs } from "./policy-parse.ts";
import { evaluatePolicy, type EvaluationContext } from "./policy-eval.ts";

export * from "./policy-parse.ts";
export * from "./policy-eval.ts";

export class PolicyEngine {
  readonly resolved: ResolvedPolicy;
  readonly workspaceRoot: string | undefined;
  readonly homeDir: string | undefined;

  constructor(resolved: ResolvedPolicy, opts: EvaluationContext = {}) {
    this.resolved = resolved;
    this.workspaceRoot = opts.workspaceRoot;
    this.homeDir = opts.homeDir;
  }

  get sha256(): string {
    return this.resolved.policySha256;
  }

  get warnings(): readonly string[] {
    return this.resolved.warnings;
  }

  evaluate(req: PolicyRequest): PolicyVerdict {
    return evaluatePolicy(this.resolved, req, { workspaceRoot: this.workspaceRoot, homeDir: this.homeDir });
  }

  static fromInputs(inputs: PolicyInputs): PolicyEngine {
    const resolved = resolvePolicy(inputs);
    return new PolicyEngine(resolved, {
      workspaceRoot: resolve(inputs.workspaceRoot),
      homeDir: inputs.homeDir ?? homedir(),
    });
  }
}

