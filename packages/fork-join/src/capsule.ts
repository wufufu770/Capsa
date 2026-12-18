import { estimateTokens } from "@capsa/shared-types";
import { pathInSet } from "./paths.js";
import {
  BOUNDARY_NOTICE,
  CAPSULE_BUDGET_HARD_CAP,
  type CapsuleDecision,
  type CapsuleFact,
  type CapsuleItemRef,
  type CapsuleManifestEntry,
  CORE_BUDGET_RATIO,
  type ContextCapsule,
  DEFAULT_CAPSULE_BUDGET,
  type DelegateRequest,
} from "./types.js";

export function resolveCapsuleBudget(requested: number | undefined, window: number): number {
  const cap = Math.min(CAPSULE_BUDGET_HARD_CAP, Math.floor(0.1 * window));
  const asked = requested ?? DEFAULT_CAPSULE_BUDGET;
  return Math.max(1, Math.min(asked, cap));
}

export function coreTokenCount(input: {
  readonly l0: string;
  readonly decisions: readonly CapsuleDecision[];
  readonly delegate: DelegateRequest;
}): number {
  const decisionText = input.decisions.map((item) => item.text).join("\n");
  const l2 = [
    input.delegate.objective,
    input.delegate.brief,
    input.delegate.deliverables.join("\n"),
    input.delegate.prohibitions.join("\n"),
    input.delegate.readSet.join("\n"),
  ].join("\n");
  return estimateTokens([input.l0, decisionText, l2, BOUNDARY_NOTICE].join("\n"));
}

export function selectFacts(
  facts: readonly CapsuleFact[],
  readSet: readonly string[],
  includeFactIds: readonly string[],
): CapsuleFact[] {
  const active = facts.filter((fact) => fact.status === "active");
  const selected = new Set<string>();
  for (const fact of active) {
    const pinned = fact.pins.some((pin) => pathInSet(pin.path, readSet));
    if (pinned || includeFactIds.includes(fact.itemId)) selected.add(fact.itemId);
  }
  for (const fact of active) {
    if (selected.has(fact.itemId)) continue;
    if (fact.dependsOn.some((id) => selected.has(id))) selected.add(fact.itemId);
  }
  return active.filter((fact) => selected.has(fact.itemId));
}

export interface CapsuleBuild {
  readonly ok: true;
  readonly capsule: ContextCapsule;
}

export interface CapsuleReject {
  readonly ok: false;
  readonly reason: "core_exceeds_budget";
  readonly message: string;
}

/**
 * Assembles a capsule with no model call.
 * Main's raw messages are not a parameter and cannot be copied in.
 */
export function assembleCapsule(input: {
  readonly capsuleId: string;
  readonly snapshotId: string;
  readonly ledgerVersion: number;
  readonly constraintsVersion: number;
  readonly l0: string;
  readonly pasteRefs: readonly string[];
  readonly decisions: readonly CapsuleDecision[];
  readonly facts: readonly CapsuleFact[];
  readonly manifest: readonly CapsuleManifestEntry[];
  readonly delegate: DelegateRequest;
  readonly window: number;
}): CapsuleBuild | CapsuleReject {
  const budget = resolveCapsuleBudget(input.delegate.capsuleBudgetTokens, input.window);
  const activeDecisions = input.decisions.filter((item) => item.status === "active");
  const coreTokens = coreTokenCount({
    l0: input.l0,
    decisions: activeDecisions,
    delegate: input.delegate,
  });
  if (coreTokens > CORE_BUDGET_RATIO * budget) {
    return {
      ok: false,
      reason: "core_exceeds_budget",
      message: "核心指令/brief 过大，请收窄子任务",
    };
  }
  const selected = selectFacts(input.facts, input.delegate.readSet, input.delegate.includeFactIds);
  const newestFirst = [...selected].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
  const manifest = input.manifest.filter((entry) => entry.sensitivity !== "restricted");
  const keptFacts: CapsuleFact[] = [];
  const keptManifest: CapsuleManifestEntry[] = [];
  let used = coreTokens;
  for (const fact of newestFirst) {
    const cost = estimateTokens(fact.claim);
    if (used + cost > budget) break;
    keptFacts.push(fact);
    used += cost;
  }
  for (const entry of manifest) {
    if (used + entry.tokenEstimate > budget) break;
    keptManifest.push(entry);
    used += entry.tokenEstimate;
  }
  const items: CapsuleItemRef[] = [
    ...activeDecisions.map((item) => ({
      id: item.itemId,
      kind: item.kind,
      rev: item.rev,
    })),
    ...keptFacts.map((fact) => ({ id: fact.itemId, kind: "fact" as const, rev: fact.rev })),
  ];
  const capsule: ContextCapsule = {
    schemaVersion: 2,
    capsuleId: input.capsuleId,
    basis: {
      ledgerVersion: input.ledgerVersion,
      constraintsVersion: input.constraintsVersion,
      snapshotId: input.snapshotId,
    },
    target: { harnessId: "native" },
    l0: { userInstructionText: input.l0, userPasteRefs: input.pasteRefs },
    d: {
      constraints: activeDecisions.filter((item) => item.kind === "constraint"),
      decisions: activeDecisions.filter((item) => item.kind === "decision"),
    },
    f: keptFacts,
    l2: {
      objective: input.delegate.objective,
      brief: input.delegate.brief,
      deliverables: input.delegate.deliverables,
      prohibitions: input.delegate.prohibitions,
      readSet: input.delegate.readSet,
      writeSet: [],
      criticalScope: input.delegate.criticalScope,
    },
    manifestView: keptManifest,
    capsuleItems: items,
    truncation: {
      factsDropped: newestFirst.length - keptFacts.length,
      manifestEntriesDropped: manifest.length - keptManifest.length,
    },
    tokenEstimate: {
      tokenizer: "chars/4",
      coreTokens,
      total: used,
      budget,
    },
    boundaryNotice: BOUNDARY_NOTICE,
  };
  return { ok: true, capsule };
}

/** Fail closed if a raw main-history string was copied into the capsule. */
export function historyLeak(capsule: ContextCapsule, history: readonly string[]): string | null {
  const encoded = JSON.stringify(capsule);
  if (encoded.includes('"messages"') || encoded.includes('"transcript"')) {
    return "capsule carries a message transcript field";
  }
  for (const message of history) {
    if (message.length >= 80 && encoded.includes(message)) return message.slice(0, 40);
  }
  return null;
}
