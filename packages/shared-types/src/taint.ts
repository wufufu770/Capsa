import { InvalidEgressLabelError, TaintBlockedError } from "./errors.js";
import { type EgressClass, isEgressClass, type TaintLevel } from "./unions.js";

/** Ordered lattice: none < internal < restricted. */
export const TAINT_RANK: Readonly<Record<TaintLevel, number>> = {
  none: 0,
  internal: 1,
  restricted: 2,
};

/**
 * Highest taint an egress class may receive.
 * `local` accepts restricted; `private_enterprise` accepts internal; `public_cloud` accepts none.
 */
export const EGRESS_TAINT_CEILING: Readonly<Record<EgressClass, TaintLevel>> = {
  local: "restricted",
  private_enterprise: "internal",
  public_cloud: "none",
};

const VENDOR_CLOUD_LABEL = /^vendor_cloud:[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface TaintMetadata {
  readonly taintLevel: TaintLevel;
  readonly taintSources: readonly string[];
}

export interface TaintedInput {
  readonly sourceId: string;
  readonly taintLevel: TaintLevel;
}

export interface ContextTaintItem {
  readonly id: string;
  readonly taintLevel: TaintLevel;
  readonly taintSources?: readonly string[];
}

export function egressCeiling(egressClass: EgressClass): TaintLevel {
  return EGRESS_TAINT_CEILING[egressClass];
}

export function compareTaint(left: TaintLevel, right: TaintLevel): number {
  return TAINT_RANK[left] - TAINT_RANK[right];
}

export function maxTaint(levels: readonly TaintLevel[]): TaintLevel {
  let highest: TaintLevel = "none";
  for (const level of levels) {
    if (TAINT_RANK[level] > TAINT_RANK[highest]) highest = level;
  }
  return highest;
}

export function taintFitsEgress(taintLevel: TaintLevel, egressClass: EgressClass): boolean {
  return TAINT_RANK[taintLevel] <= TAINT_RANK[egressCeiling(egressClass)];
}

export function assertTaintFitsEgress(input: {
  taintLevel: TaintLevel;
  egressClass: EgressClass;
}): void {
  if (!taintFitsEgress(input.taintLevel, input.egressClass)) {
    throw new TaintBlockedError({
      taintLevel: input.taintLevel,
      egressClass: input.egressClass,
      ceiling: egressCeiling(input.egressClass),
    });
  }
}

/**
 * Monotonic max-taint inheritance. Sources are the ids of tainted inputs, sorted and de-duplicated.
 * Untainted inputs do not become sources.
 */
export function inheritTaint(inputs: readonly TaintedInput[]): TaintMetadata {
  const sources = new Set<string>();
  const levels: TaintLevel[] = [];
  for (const input of inputs) {
    levels.push(input.taintLevel);
    if (TAINT_RANK[input.taintLevel] > 0) sources.add(input.sourceId);
  }
  return {
    taintLevel: maxTaint(levels),
    taintSources: [...sources].sort(),
  };
}

/**
 * Context-window form of max-taint inheritance.
 * A tainted item contributes its own id and any sources it already carries.
 */
export function inheritContextTaint(items: readonly ContextTaintItem[]): TaintMetadata {
  const sources = new Set<string>();
  const levels: TaintLevel[] = [];
  for (const item of items) {
    levels.push(item.taintLevel);
    if (TAINT_RANK[item.taintLevel] > 0) {
      sources.add(item.id);
      for (const source of item.taintSources ?? []) sources.add(source);
    }
  }
  return {
    taintLevel: maxTaint(levels),
    taintSources: [...sources].sort(),
  };
}

/**
 * Map a provider label onto the SQLite egress lattice.
 * `vendor_cloud:<id>` is public cloud. `local` and `private_enterprise` pass through.
 */
export function parseProviderEgressLabel(label: string): EgressClass {
  if (isEgressClass(label)) return label;
  if (VENDOR_CLOUD_LABEL.test(label)) return "public_cloud";
  throw new InvalidEgressLabelError(label);
}
