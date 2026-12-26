import { maxTaintOf, type TaintLevel } from "@capsa/shared-types";
import type {
  EgressClass,
  HandoffClaim,
  HandoffRecord,
  HandoffVerdict,
  LedgerItem,
  RuntimeEvent,
} from "@capsa/shared-types";
import type { ContentAddressedStore, Repositories } from "@capsa/state-store";
import { sha256Hex, shortId } from "@capsa/state-store";
import type { LedgerService } from "./ledger.ts";
import type { SnapshotService } from "./snapshot.ts";
import { validateHandoff, type SchemaIssue, type SchemaValidation } from "./schema.ts";
import { StageAVerifier, isHighImpact, type StageAClaimResult, type StageAVerifyOutput } from "./verifier.ts";
import { classifyClaim, handoffEventLine, type RuleDisposition } from "./rules.ts";
import { StageBReconciler, type StageBDecision, type StageBResult } from "./stage-b.ts";

/**
 * Handoff orchestration (spec §5.1-§5.8):
 *   schema validation (one repair) -> Stage A (zero-token deterministic)
 *   -> Rule Engine -> Stage B (only PENDING) -> ledger + handoff verdict + event.
 */

export interface SubmitHandoffInput {
  taskId: string;
  branchId: string;
  handoffId?: string;
  raw: unknown;
  capsule: {
    snapshotId: string;
    constraintsVersion: number;
    criticalScope: string[];
    readSet: string[];
  };
  /** Ledger items invalidated since fork (revoked/superseded/needs_reverify/rev changed). */
  staleItemIds?: Set<string>;
  /** User instruction (L0) passed to Stage B. */
  userInstruction: string;
  providerId: string;
  modelId: string;
  egressClass: EgressClass;
  /** Optional single repair round-trip for schema-invalid JSON (spec §5.2). */
  repair?: (input: { raw: unknown; issues: SchemaIssue[] }) => Promise<unknown | null>;
  /** Monotonic taint inherited from the Branch execution. */
  taintLevel?: TaintLevel;
  taintSources?: string[];
}

export interface ClaimDisposition {
  claimId: string;
  claimType: string;
  disposition: RuleDisposition | "STAGE_B_ACCEPTED" | "STAGE_B_DEFERRED" | "STAGE_B_REJECTED" | "STAGE_B_MORE_EVIDENCE";
  ruleId: string;
  reason: string;
  effectiveImpact: string;
  verificationStatus: string;
  ledgerItemId?: string;
}

export interface HandoffOutcome {
  handoffId: string;
  branchId: string;
  verdict: HandoffVerdict;
  hardStale: boolean;
  schemaOk: boolean;
  schemaIssues: SchemaIssue[];
  stageA: StageAVerifyOutput;
  stageB?: StageBResult;
  dispositions: ClaimDisposition[];
  accepted: number;
  deferred: number;
  rejected: number;
  pendingResolved: number;
  ledgerItems: LedgerItem[];
  stageBTokens: number;
  eventLine: string;
  /** Top-level basis / rationale from the structured handoff. */
  basis?: string;
  /** Explicit + downgraded unverified assumptions (never written to Task Anchor). */
  unverifiedAssumptions: string[];
  /** Open / remaining items reported by the branch. */
  openItems: string[];
  /** True when this submission was deduplicated as an idempotent replay. */
  duplicate?: boolean;
}

export interface HandoffOrchestratorDeps {
  repos: Repositories;
  ledger: LedgerService;
  snapshots: SnapshotService;
  cas?: ContentAddressedStore;
  stageB: StageBReconciler;
  verifier: StageAVerifier;
  now?: () => string;
  emit?: (event: RuntimeEvent) => void;
}

const taskReconcileQueues = new Map<string, Promise<unknown>>();

export class HandoffOrchestrator {
  constructor(private readonly deps: HandoffOrchestratorDeps) {}

  /**
   * Submit a Branch handoff for deterministic verification and reconciliation.
   * Serialized per taskId so concurrent Branches commit atomically in deterministic order.
   */
  async submit(input: SubmitHandoffInput): Promise<HandoffOutcome> {
    const prev = taskReconcileQueues.get(input.taskId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.submitSerialized(input));
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    taskReconcileQueues.set(input.taskId, tail);
    try {
      return await run;
    } finally {
      if (taskReconcileQueues.get(input.taskId) === tail) {
        taskReconcileQueues.delete(input.taskId);
      }
    }
  }

  private buildDuplicateOutcome(existing: { handoff_id: string; branch_id: string; verdict: string }, input: SubmitHandoffInput): HandoffOutcome {
    const verdict = existing.verdict as HandoffVerdict;
    return {
      handoffId: existing.handoff_id,
      branchId: input.branchId,
      verdict,
      hardStale: false,
      schemaOk: verdict !== "rejected",
      schemaIssues: [],
      stageA: { claims: [], structuralRejects: 0, unverifiable: 0, tokensUsed: 0 },
      dispositions: [],
      accepted: 0,
      deferred: 0,
      rejected: 0,
      pendingResolved: 0,
      ledgerItems: [],
      stageBTokens: 0,
      eventLine: `[System: Duplicate handoff ignored (already recorded as ${existing.handoff_id}, verdict=${verdict})]`,
      unverifiedAssumptions: [],
      openItems: [],
      duplicate: true,
    };
  }

  private async submitSerialized(input: SubmitHandoffInput): Promise<HandoffOutcome> {
    const handoffId = input.handoffId ?? shortId("handoff");
    // Idempotency guard #1: exact handoffId replay.
    const existingById = this.deps.repos.handoffs.get(handoffId);
    if (existingById) {
      return this.buildDuplicateOutcome(existingById, input);
    }
    // Idempotency guard #2: identical raw payload replay for the same (taskId, branchId).
    const incomingRawSha = sha256Hex(JSON.stringify(input.raw ?? {}));
    const existingForBranch = this.deps.repos.handoffs.listByBranch(input.taskId, input.branchId);
    for (const row of existingForBranch) {
      const art = this.deps.repos.artifacts.get(row.raw_artifact_id);
      if (art && art.sha256 === incomingRawSha) {
        return this.buildDuplicateOutcome(row, input);
      }
    }
    let validation: SchemaValidation = validateHandoff(input.raw);
    let rawForStorage: unknown = input.raw;
    if (!validation.ok && input.repair) {
      const repaired = await input.repair({ raw: input.raw, issues: validation.issues });
      if (repaired !== null && repaired !== undefined) {
        const second = validateHandoff(repaired);
        validation = second;
        rawForStorage = repaired;
      }
    }

    const task = this.deps.repos.tasks.get(input.taskId);
    const hardStale = (task?.constraints_version ?? input.capsule.constraintsVersion) !== input.capsule.constraintsVersion;
    const rawArtifactId = await this.persistRaw(input, rawForStorage, handoffId);

    // Schema-invalid handoff: reject outright, no Stage A/B, no ledger writes.
    if (!validation.ok) {
      await this.deps.repos.handoffs.insert({
        handoffId,
        taskId: input.taskId,
        branchId: input.branchId,
        rawArtifactId,
        claims: [],
      });
      await this.deps.repos.handoffs.finalize(handoffId, "rejected");
      const outcome: HandoffOutcome = {
        handoffId,
        branchId: input.branchId,
        verdict: "rejected",
        hardStale,
        schemaOk: false,
        schemaIssues: validation.issues,
        stageA: { claims: [], structuralRejects: 0, unverifiable: 0, tokensUsed: 0 },
        dispositions: [],
        accepted: 0,
        deferred: 0,
        rejected: 0,
        pendingResolved: 0,
        ledgerItems: [],
        stageBTokens: 0,
        eventLine: handoffEventLine(handoffId, { accepted: 0, deferred: 0, rejected: 1, pending: 0 }),
        ...(validation.basis ? { basis: validation.basis } : {}),
        unverifiedAssumptions: validation.unverifiedAssumptions,
        openItems: validation.openItems,
      };
      this.emit(outcome);
      return outcome;
    }

    const claims = validation.claims;
    await this.deps.repos.handoffs.insert({
      handoffId,
      taskId: input.taskId,
      branchId: input.branchId,
      rawArtifactId,
      claims,
    });

    const snapshotView = this.deps.ledger.snapshot(input.taskId);
    const existingFacts = this.deps.ledger.snapshot(input.taskId).facts;

    // --- Stage A (deterministic, zero tokens) ---------------------------------
    const stageA = this.deps.verifier.verify({
      snapshotId: input.capsule.snapshotId,
      claims,
      criticalScope: input.capsule.criticalScope,
      readSet: input.capsule.readSet,
      existingFacts,
    });
    await this.deps.repos.handoffs.setStageA(handoffId, stageA);

    const byClaim = new Map<string, StageAClaimResult>(stageA.claims.map((r) => [r.claimId, r]));
    const knownItemIds = new Set(this.deps.repos.ledger.listAll(input.taskId).map((i) => i.itemId));
    const staleItemIds = input.staleItemIds ?? new Set<string>();

    const dispositions = new Map<string, ClaimDisposition>();
    const pending: { claim: HandoffClaim; verification: StageAClaimResult }[] = [];
    const acceptedClaims: { claim: HandoffClaim; verification: StageAClaimResult }[] = [];

    // --- Rule Engine (zero tokens) -------------------------------------------
    for (const claim of claims) {
      const verification = byClaim.get(claim.claimId)!;
      const verdict = classifyClaim({
        claim,
        verification,
        hardStale,
        staleItemIds,
        knownItemIds,
        hasConflict: verification.conflict === true,
      });
      const base: ClaimDisposition = {
        claimId: claim.claimId,
        claimType: verification.claimType,
        disposition: verdict.disposition,
        ruleId: verdict.ruleId,
        reason: verdict.reason,
        effectiveImpact: verification.effectiveImpact,
        verificationStatus: verification.status,
      };
      if (verdict.disposition === "AUTO_ACCEPT_OBSERVATION") {
        acceptedClaims.push({ claim, verification });
        dispositions.set(claim.claimId, base);
      } else if (verdict.disposition === "PENDING") {
        dispositions.set(claim.claimId, base);
        pending.push({ claim, verification });
      } else {
        dispositions.set(claim.claimId, base);
      }
    }

    // --- AUTO_ACCEPT_OBSERVATION: write full-line facts to F ------------------
    const ledgerItems: LedgerItem[] = [];
    for (const { claim, verification } of acceptedClaims) {
      const item = await this.acceptObservation(input.taskId, handoffId, claim, verification);
      ledgerItems.push(item);
      const disp = dispositions.get(claim.claimId)!;
      disp.ledgerItemId = item.itemId;
    }

    // --- Stage B for PENDING only --------------------------------------------
    let stageBResult: StageBResult | undefined;
    if (pending.length > 0) {
      stageBResult = await this.deps.stageB.reconcile({
        taskId: input.taskId,
        // Attribute Stage B usage to the Branch whose reservation covers it.
        agentId: input.branchId,
        providerId: input.providerId,
        modelId: input.modelId,
        egressClass: input.egressClass,
        userInstruction: input.userInstruction,
        constraints: snapshotView.constraints,
        decisions: snapshotView.decisions,
        facts: snapshotView.facts,
        ...(input.taintLevel ? { taintLevel: input.taintLevel } : {}),
        ...(input.taintSources ? { taintSources: input.taintSources } : {}),
        handoffSummary: validation.summary,
        pending,
      });
      await this.applyStageB(input, handoffId, pending, stageBResult.decisions, dispositions, ledgerItems);
    }

    const dispList = [...dispositions.values()];
    const accepted = acceptedClaims.length + dispList.filter((d) => d.disposition === "STAGE_B_ACCEPTED").length;
    const deferred =
      dispList.filter((d) => d.disposition === "AUTO_DEFER").length +
      dispList.filter((d) => d.disposition === "STAGE_B_DEFERRED" || d.disposition === "STAGE_B_MORE_EVIDENCE").length;
    const rejected = dispList.filter((d) => d.disposition === "AUTO_REJECT" || d.disposition === "STAGE_B_REJECTED").length;
    const pendingResolved = dispList.filter((d) => d.disposition.startsWith("STAGE_B_")).length;

    let verdict: HandoffVerdict;
    if (claims.length === 0) verdict = "accepted";
    else if (rejected === claims.length) verdict = "rejected";
    else if (accepted === claims.length) verdict = "accepted";
    else if (accepted > 0) verdict = "partial";
    else verdict = "deferred";

    await this.deps.repos.handoffs.finalize(handoffId, verdict, stageBResult ? { decisions: stageBResult.decisions } : undefined);

    const downgradedAssumptions = dispList
      .filter((d) => d.ruleId === "AUTO_DEF_NO_EVIDENCE" || d.disposition === "STAGE_B_MORE_EVIDENCE")
      .map((d) => {
        const c = claims.find((cl) => cl.claimId === d.claimId);
        return c ? `[${d.claimId}] ${c.statement} (${d.reason})` : `[${d.claimId}] ${d.reason}`;
      });
    const unverifiedAssumptions = [...validation.unverifiedAssumptions];
    for (const a of downgradedAssumptions) {
      if (!unverifiedAssumptions.includes(a)) unverifiedAssumptions.push(a);
    }

    const outcome: HandoffOutcome = {
      handoffId,
      branchId: input.branchId,
      verdict,
      hardStale,
      schemaOk: true,
      schemaIssues: [],
      stageA,
      stageB: stageBResult,
      dispositions: dispList,
      accepted,
      deferred,
      rejected,
      pendingResolved,
      ledgerItems,
      stageBTokens: stageBResult?.inputTokens ?? 0,
      eventLine: handoffEventLine(handoffId, { accepted, deferred, rejected, pending: pending.length }),
      ...(validation.basis ? { basis: validation.basis } : {}),
      unverifiedAssumptions,
      openItems: validation.openItems,
    };
    this.emit(outcome);
    return outcome;
  }

  /** Store the raw handoff JSON as a single-track L3 CAS artifact. */
  private async persistRaw(input: SubmitHandoffInput, raw: unknown, handoffId: string): Promise<string> {
    const text = JSON.stringify(raw ?? {});
    if (this.deps.cas) {
      const manifest = this.deps.cas.put(text, {
        kind: "handoff_raw",
        origin: `branch:${input.branchId}`,
        trustClass: "L3",
        taintLevel: "none",
      });
      await this.deps.repos.artifacts.insert({
        artifactId: manifest.artifactId,
        taskId: input.taskId,
        kind: "handoff_raw",
        sha256: manifest.sha256,
        byteSize: manifest.byteSize,
        trustClass: "L3",
        origin: `branch:${input.branchId}`,
        tags: ["handoff", handoffId],
      });
      return manifest.artifactId;
    }
    // Without a CAS (unit tests) use a tiny local CAS-less artifact row.
    const sha = sha256Hex(text);
    const artifactId = shortId("art");
    await this.deps.repos.artifacts.insert({
      artifactId,
      taskId: input.taskId,
      kind: "handoff_raw",
      sha256: sha,
      byteSize: Buffer.byteLength(text),
      trustClass: "L3",
      origin: `branch:${input.branchId}`,
      tags: ["handoff", handoffId],
    });
    return artifactId;
  }

  private async acceptObservation(taskId: string, handoffId: string, claim: HandoffClaim, verification: StageAClaimResult): Promise<LedgerItem> {
    const pin = verification.pins?.[0];
    const header = pin ? `[${pin.path} L${pin.startLine}-L${pin.endLine}]` : "[snapshot evidence]";
    // The statement NEVER enters F; only the complete original lines do (M4a/M4b).
    const textContent = `${header}\n${(verification.matchedLines ?? []).join("\n")}`;
    return this.deps.ledger.addObservation(taskId, {
      textContent,
      evidencePins: verification.pins ?? [],
      dependsOn: claim.dependsOn ?? [],
      mergedBy: "runtime",
      taintLevel: verification.taintLevel ?? "none",
      taintSources: pin ? [`snapshot:${pin.artifactId}`] : [],
      acceptedFrom: handoffId,
      ruleId: "AUTO_OBS_01",
    });
  }

  private async applyStageB(
    input: SubmitHandoffInput,
    handoffId: string,
    pending: { claim: HandoffClaim; verification: StageAClaimResult }[],
    decisions: StageBDecision[],
    dispositions: Map<string, ClaimDisposition>,
    ledgerItems: LedgerItem[],
  ): Promise<void> {
    const pendingById = new Map(pending.map((p) => [p.claim.claimId, p]));
    for (const decision of decisions) {
      const p = pendingById.get(decision.claimId);
      if (!p) continue;
      const disp = dispositions.get(decision.claimId)!;
      switch (decision.verdict) {
        case "ACCEPT_ASSERTION": {
          // High-impact ACCEPT requires deterministic verified status (runtime invariant, §5.6).
          if (isHighImpact(p.verification.effectiveImpact) && p.verification.status !== "verified") {
            disp.disposition = "STAGE_B_DEFERRED";
            disp.reason = `high impact not verified; ${decision.rationale}`;
            break;
          }
          // Hard runtime invariant: NO claim lacking verified evidence pins
          // may enter the Ledger / Task Anchor, regardless of impact level.
          if (!p.verification.pins || p.verification.pins.length === 0) {
            disp.disposition = "STAGE_B_MORE_EVIDENCE";
            disp.reason = `missing verified evidence pins; blocked from Task Anchor (downgraded to unverified assumption): ${decision.rationale}`;
            break;
          }
          const evidenceText = (p.verification.matchedLines ?? []).join("\n");
          const textContent = evidenceText
            ? `${p.claim.statement}\n${evidenceText}`
            : p.claim.statement;
          const item = await this.deps.ledger.addAssertion(input.taskId, {
            textContent,
            evidencePins: p.verification.pins ?? [],
            dependsOn: p.claim.dependsOn ?? [],
            mergedBy: "stage_b",
            taintLevel: p.verification.taintLevel ?? "none",
            taintSources: p.verification.pins?.map((pin) => `snapshot:${pin.artifactId}`) ?? [],
            acceptedFrom: handoffId,
            ruleId: "STAGE_B_ACCEPT",
          });
          ledgerItems.push(item);
          disp.disposition = "STAGE_B_ACCEPTED";
          disp.reason = decision.rationale || disp.reason;
          disp.ledgerItemId = item.itemId;
          break;
        }
        case "REJECT":
          disp.disposition = "STAGE_B_REJECTED";
          disp.reason = decision.rationale || disp.reason;
          break;
        case "REQUEST_MORE_EVIDENCE":
          disp.disposition = "STAGE_B_MORE_EVIDENCE";
          disp.reason = decision.rationale || disp.reason;
          break;
        default:
          disp.disposition = "STAGE_B_DEFERRED";
          disp.reason = decision.rationale || disp.reason;
          break;
      }
    }
  }

  private emit(outcome: HandoffOutcome): void {
    this.deps.emit?.({
      type: "handoff",
      branchId: outcome.branchId,
      handoffId: outcome.handoffId,
      verdict: outcome.verdict,
      accepted: outcome.accepted,
      pending: outcome.deferred,
    });
  }

  /** Load a stored handoff as a typed record. */
  getRecord(handoffId: string): HandoffRecord | undefined {
    const row = this.deps.repos.handoffs.get(handoffId);
    if (!row) return undefined;
    return {
      handoffId: row.handoff_id,
      taskId: row.task_id,
      branchId: row.branch_id,
      rawArtifactId: row.raw_artifact_id,
      claims: JSON.parse(row.claims_json) as HandoffClaim[],
      stageA: row.stage_a_json ? (JSON.parse(row.stage_a_json) as StageAVerifyOutput) : undefined,
      stageB: row.stage_b_json ? (JSON.parse(row.stage_b_json) as unknown as HandoffRecord["stageB"]) : undefined,
      verdict: row.verdict as HandoffVerdict,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at ?? undefined,
    };
  }
}