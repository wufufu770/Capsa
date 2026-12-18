import type { EgressClass, TaintLevel, TaskActor } from "./unions.js";

export class CapsaError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Model Gateway refuses a send that would cross the egress ceiling. */
export class TaintBlockedError extends CapsaError {
  readonly taintLevel: TaintLevel;
  readonly egressClass: EgressClass;
  readonly ceiling: TaintLevel;

  constructor(input: { taintLevel: TaintLevel; egressClass: EgressClass; ceiling: TaintLevel }) {
    super(
      "TAINT_BLOCKED",
      `Blocked send of taint ${input.taintLevel} to ${input.egressClass} (ceiling ${input.ceiling}). Strip the tainted context, or record a one-time approval when policy allows it.`,
    );
    this.taintLevel = input.taintLevel;
    this.egressClass = input.egressClass;
    this.ceiling = input.ceiling;
  }
}

/** Application-level twin of the tasks.status CHECK constraint. */
export class InvalidStateTransitionError extends CapsaError {
  readonly from: string;
  readonly to: string;
  readonly actor: string;

  constructor(from: string, to: string, actor: TaskActor | string, detail?: string) {
    super(
      "INVALID_STATE_TRANSITION",
      detail ?? `Cannot move task from ${from} to ${to} as ${actor}.`,
    );
    this.from = from;
    this.to = to;
    this.actor = actor;
  }
}

/**
 * Raised when a sandbox call cannot be enforced.
 * Phase 0 always raises this for execution methods.
 */
export class SandboxCapabilityError extends CapsaError {
  readonly missing: readonly string[];

  constructor(message: string, missing: readonly string[]) {
    super("SANDBOX_CAPABILITY", message);
    this.missing = missing;
  }
}

export class InvalidEgressLabelError extends CapsaError {
  readonly label: string;

  constructor(label: string) {
    super(
      "INVALID_EGRESS_LABEL",
      `Unknown egress label "${label}". Expected local, private_enterprise, public_cloud, or vendor_cloud:<id>.`,
    );
    this.label = label;
  }
}

/** Honest boundary for a package that is registered but not implemented in Phase 0. */
export class Phase0BoundaryError extends CapsaError {
  readonly feature: string;

  constructor(feature: string) {
    super(
      "PHASE0_NOT_IMPLEMENTED",
      `${feature} is registered in the Phase 0 skeleton and is not implemented yet.`,
    );
    this.feature = feature;
  }
}
