import { randomBytes } from "node:crypto";
import { assemblePrompt, type EvidencePin, sha256Text } from "@capsa/shared-types";
import {
  type CasStore,
  insertArtifact,
  insertLedger,
  insertMessage,
  listAudit,
  listLedgerAll,
  nextMessageSeq,
  parseEvidencePinsJson,
  type StateStore,
} from "@capsa/state-store";
import { appendForkAudit } from "./audit.js";
import { instructionPromotions } from "./prompt.js";
import { decideRules, type LedgerPin, staleItemIds } from "./rules.js";
import { containsForbidden, parseHandoffPayload } from "./schema.js";
import { refreshBreaker, taskBudget } from "./slots.js";
import { formatObservation, verifyClaims } from "./stage-a.js";
import { adjudicatePending, stageBBudget } from "./stage-b.js";
import type {
  BranchSandbox,
  CapsuleItemRef,
  CollaborationConfig,
  HandoffClaim,
  SnapshotFile,
  StageBModel,
} from "./types.js";

export interface ReconcileResult {
  readonly handoffId: string;
  readonly verdict: "pending" | "accepted" | "partial" | "deferred" | "rejected";
  readonly systemEvent: string;
  readonly observations: number;
  readonly assertions: number;
  readonly deferred: number;
  readonly pending: number;
  readonly rejected: number;
  readonly instructionPromotions: number;
  readonly blockedLaundering: number;
  readonly repairable: boolean;
  readonly controlTokens: number;
}

export function systemEventLine(input: {
  readonly handoffId: string;
  readonly observations: number;
  readonly deferred: number;
  readonly pending: number;
  readonly rejected: number;
}): string {
  const parts = [`${input.observations} observations recorded to F`];
  if (input.deferred > 0) parts.push(`${input.deferred} auto-deferred`);
  if (input.pending > 0) parts.push(`${input.pending} pending Stage B`);
  if (input.rejected > 0) parts.push(`${input.rejected} rejected`);
  return `[System: Handoff ${input.handoffId} — ${parts.join(", ")} (ref: ${input.handoffId})]`;
}

export async function reconcileHandoff(input: {
  readonly store: StateStore;
  readonly cas: CasStore;
  readonly sandbox: BranchSandbox;
  readonly taskId: string;
  readonly branchId: string;
  readonly agentId: string;
  readonly policySha256: string;
  readonly payload: unknown;
  readonly mode: "full" | "brief-only";
  readonly files: readonly SnapshotFile[];
  readonly snapshotId: string;
  readonly capsuleItems: readonly CapsuleItemRef[];
  readonly criticalScope: readonly string[];
  readonly l0: string;
  readonly stageB: StageBModel | null;
  readonly mainBudgetTokens: number;
  readonly config: CollaborationConfig;
  readonly now: string;
}): Promise<ReconcileResult> {
  const parsed = parseHandoffPayload(input.payload);
  if (!parsed.ok || containsForbidden(input.payload)) {
    return rejectSchema(input, parsed.ok ? "derived field" : parsed.reason);
  }
  if (input.mode === "brief-only")
    return storeBriefOnly(input, parsed.handoff.claims, parsed.handoff.summary);
  const prelude = await input.store.immediate((db) => {
    const task = taskBudget(db, input.taskId);
    const ledger = listLedgerAll(db, input.taskId);
    return { task, ledger };
  });
  const basis = await input.store.immediate((db) => {
    const slot = db
      .prepare("SELECT basis_constraints_v FROM slots WHERE branch_id = ?")
      .get(input.branchId) as { basis_constraints_v: number } | undefined;
    return slot?.basis_constraints_v ?? prelude.task?.constraints_version ?? 1;
  });
  const stale = prelude.task !== undefined && prelude.task.constraints_version !== basis;
  const current = new Map(
    prelude.ledger.map((row) => [row.item_id, { rev: row.rev, status: row.status }]),
  );
  const known = new Set(prelude.ledger.map((row) => row.item_id));
  const pins: LedgerPin[] = prelude.ledger.flatMap((row) =>
    parseEvidencePinsJson(row.evidence_pins_json).map((pin) => ({
      path: pin.path,
      startLine: pin.startLine,
      endLine: pin.endLine,
      rangeSha256: pin.rangeSha256,
      status: row.status,
    })),
  );
  const verification = await verifyClaims({
    sandbox: input.sandbox,
    snapshotId: input.snapshotId,
    files: input.files,
    claims: parsed.handoff.claims,
  });
  const rules = decideRules({
    claims: parsed.handoff.claims,
    verification,
    hardStale: stale,
    staleIds: staleItemIds(input.capsuleItems, current),
    knownItemIds: known,
    criticalScope: input.criticalScope,
    ledgerPins: pins,
  });
  const pendingClaims = parsed.handoff.claims.filter((claim) =>
    rules.some((rule) => rule.claimId === claim.claimId && rule.disposition === "PENDING"),
  );
  const stage = await adjudicatePending({
    model: input.stageB,
    l0: input.l0,
    decisions: prelude.ledger
      .filter((row) => row.trust_class === "D")
      .map((row) => row.text_content),
    facts: prelude.ledger
      .filter((row) => row.kind === "observation")
      .map((row) => row.text_content),
    pending: pendingClaims,
    rules,
    summary: parsed.handoff.summary,
    budgetTokens: stageBBudget(input.mainBudgetTokens),
  });
  return input.store.immediate((db) => {
    const fresh = taskBudget(db, input.taskId);
    const aborted = fresh !== undefined && fresh.constraints_version !== basis;
    const counts = { observations: 0, assertions: 0, deferred: 0, pending: 0, rejected: 0 };
    let blocked = stage.blockedLaundering ? 1 : 0;
    const pendingDecisions = new Map(stage.decisions.map((item) => [item.claimId, item]));
    for (const rule of rules) {
      if (rule.disposition === "AUTO_REJECT" || aborted) {
        counts.rejected += 1;
        continue;
      }
      if (rule.disposition === "AUTO_DEFER") {
        counts.deferred += 1;
        continue;
      }
      if (rule.disposition === "AUTO_ACCEPT_OBSERVATION") {
        const wrote = writeObservation(
          db,
          input,
          parsed.handoff.claims,
          verification,
          rule.claimId,
        );
        if (wrote) counts.observations += 1;
        else blocked += 1;
        continue;
      }
      const decision = pendingDecisions.get(rule.claimId);
      if (stage.blockedLaundering || !decision) {
        if (input.stageB === null) counts.pending += 1;
        else counts.deferred += 1;
        continue;
      }
      if (decision.action === "REJECT") {
        counts.rejected += 1;
        continue;
      }
      if (decision.action !== "ACCEPT_ASSERTION") {
        counts.deferred += 1;
        continue;
      }
      const verificationRow = verification.find((item) => item.claimId === rule.claimId);
      if (rule.effectiveImpact === "high" && verificationRow?.status !== "verified") {
        counts.deferred += 1;
        continue;
      }
      const wrote = writeAssertion(db, input, parsed.handoff.claims, verification, rule.claimId);
      if (wrote) counts.assertions += 1;
      else blocked += 1;
    }
    const verdict = verdictOf(counts);
    const handoffId = persistHandoff(db, input, {
      claims: parsed.handoff.claims,
      verdict,
      stageA: {
        allRejected:
          counts.rejected === parsed.handoff.claims.length && parsed.handoff.claims.length > 0,
        hardStale: stale || aborted,
        verification,
        rules,
      },
      stageB: stage.decisions,
      payload: input.payload,
    });
    const event = systemEventLine({ handoffId, ...counts });
    const seq = nextMessageSeq(db, input.taskId, input.agentId);
    insertMessage(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      seq,
      role: "system",
      trustClass: "L3",
      taintLevel: "none",
      taintSources: [],
      contentText: event,
      now: input.now,
    });
    appendForkAudit(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      eventType: "handoff.reconcile",
      policySha256: input.policySha256,
      payload: { handoffId, verdict, ...counts, blockedLaundering: blocked },
      now: input.now,
    });
    refreshBreaker(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      policySha256: input.policySha256,
      now: input.now,
      config: input.config,
    });
    return {
      handoffId,
      verdict,
      systemEvent: event,
      ...counts,
      instructionPromotions: 0,
      blockedLaundering: blocked,
      repairable: false,
      controlTokens: stage.promptTokens,
    };
  });
}

function writeObservation(
  db: Parameters<typeof insertLedger>[0],
  input: { readonly taskId: string; readonly snapshotId: string; readonly now: string },
  claims: readonly HandoffClaim[],
  verification: readonly {
    claimId: string;
    matchedLinesText?: string;
    rangeSha256?: string;
    path?: string;
    startLine?: number;
    endLine?: number;
  }[],
  claimId: string,
): boolean {
  const claim = claims.find((item) => item.claimId === claimId);
  const verified = verification.find((item) => item.claimId === claimId);
  if (!claim || !verified?.matchedLinesText || !verified.rangeSha256 || !verified.path)
    return false;
  if (verified.startLine === undefined || verified.endLine === undefined) return false;
  const text = formatObservation(
    verified.path,
    verified.startLine,
    verified.endLine,
    verified.matchedLinesText,
  );
  const prompt = assemblePrompt([
    { id: claimId, trustClass: "F", origin: "workspace_file", kind: "observation", text },
  ]);
  if (instructionPromotions(prompt) > 0) return false;
  const pin: EvidencePin = {
    snapshotId: input.snapshotId,
    path: verified.path,
    startLine: verified.startLine,
    endLine: verified.endLine,
    rangeSha256: verified.rangeSha256,
  };
  insertLedger(db, {
    taskId: input.taskId,
    trustClass: "F",
    kind: "observation",
    text,
    mergedBy: "runtime",
    dependsOn: claim.dependsOn ?? [],
    evidencePins: [pin],
    now: input.now,
  });
  return true;
}

function writeAssertion(
  db: Parameters<typeof insertLedger>[0],
  input: { readonly taskId: string; readonly snapshotId: string; readonly now: string },
  claims: readonly HandoffClaim[],
  verification: readonly {
    claimId: string;
    rangeSha256?: string;
    path?: string;
    startLine?: number;
    endLine?: number;
  }[],
  claimId: string,
): boolean {
  const claim = claims.find((item) => item.claimId === claimId);
  if (!claim) return false;
  const prompt = assemblePrompt([
    {
      id: claimId,
      trustClass: "F",
      origin: "stage_b",
      kind: "assertion",
      text: claim.statement,
    },
  ]);
  if (instructionPromotions(prompt) > 0) return false;
  const verified = verification.find((item) => item.claimId === claimId);
  const pins: EvidencePin[] = [];
  if (verified?.rangeSha256 && verified.path && verified.startLine && verified.endLine) {
    pins.push({
      snapshotId: input.snapshotId,
      path: verified.path,
      startLine: verified.startLine,
      endLine: verified.endLine,
      rangeSha256: verified.rangeSha256,
    });
  }
  insertLedger(db, {
    taskId: input.taskId,
    trustClass: "F",
    kind: "assertion",
    text: claim.statement,
    mergedBy: "stage_b",
    dependsOn: claim.dependsOn ?? [],
    evidencePins: pins,
    now: input.now,
  });
  return true;
}

function verdictOf(counts: {
  observations: number;
  assertions: number;
  deferred: number;
  pending: number;
  rejected: number;
}): ReconcileResult["verdict"] {
  const kept = counts.observations + counts.assertions;
  const rest = counts.deferred + counts.pending + counts.rejected;
  if (counts.pending > 0 && kept === 0 && counts.deferred === 0 && counts.rejected === 0)
    return "pending";
  if (kept > 0 && rest === 0) return "accepted";
  if (kept > 0) return "partial";
  if (counts.deferred > 0 && counts.rejected === 0 && counts.pending === 0) return "deferred";
  if (counts.pending > 0) return "pending";
  return "rejected";
}

function persistHandoff(
  db: Parameters<typeof insertArtifact>[0],
  input: {
    readonly cas: CasStore;
    readonly taskId: string;
    readonly branchId: string;
    readonly now: string;
  },
  body: {
    readonly claims: readonly HandoffClaim[];
    readonly verdict: ReconcileResult["verdict"];
    readonly stageA: Record<string, unknown>;
    readonly stageB: unknown;
    readonly payload: unknown;
  },
): string {
  const bytes = Buffer.from(JSON.stringify(body.payload));
  const stored = input.cas.put(bytes);
  const rawId = insertArtifact(db, {
    taskId: input.taskId,
    kind: "handoff_raw",
    sha256: stored.sha256,
    byteSize: stored.byteSize,
    trustClass: "L3",
    taintLevel: "none",
    taintSources: [],
    origin: "handoff",
    now: input.now,
  });
  const handoffId = `hof_${randomBytes(4).toString("hex")}`;
  db.prepare(
    `INSERT INTO handoffs (
      handoff_id, task_id, branch_id, raw_artifact_id, claims_json,
      stage_a_json, stage_b_json, verdict, created_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    handoffId,
    input.taskId,
    input.branchId,
    rawId,
    JSON.stringify(body.claims),
    JSON.stringify(body.stageA),
    JSON.stringify(body.stageB),
    body.verdict,
    input.now,
    input.now,
  );
  return handoffId;
}

async function rejectSchema(
  input: {
    readonly store: StateStore;
    readonly cas: CasStore;
    readonly taskId: string;
    readonly branchId: string;
    readonly agentId: string;
    readonly policySha256: string;
    readonly payload: unknown;
    readonly config: CollaborationConfig;
    readonly now: string;
  },
  reason: string,
): Promise<ReconcileResult> {
  return input.store.immediate((db) => {
    const prior = listAudit(db).filter((row) => {
      if (row.task_id !== input.taskId || row.event_type !== "handoff.invalid") return false;
      const payload = JSON.parse(row.payload_json) as { branchId?: string };
      return payload.branchId === input.branchId;
    }).length;
    appendForkAudit(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      eventType: "handoff.invalid",
      policySha256: input.policySha256,
      payload: { branchId: input.branchId, reason },
      now: input.now,
    });
    if (prior < 1) {
      return emptyResult("", "rejected", true, 0);
    }
    const handoffId = persistHandoff(db, input, {
      claims: [],
      verdict: "partial",
      stageA: { allRejected: true, hardStale: false, schema: reason, packageStatus: "partial" },
      stageB: [],
      payload: input.payload,
    });
    refreshBreaker(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      policySha256: input.policySha256,
      now: input.now,
      config: input.config,
    });
    const event = systemEventLine({
      handoffId,
      observations: 0,
      deferred: 0,
      pending: 0,
      rejected: 1,
    });
    return { ...emptyResult(handoffId, "partial", false, 0), systemEvent: event, rejected: 1 };
  });
}

async function storeBriefOnly(
  input: {
    readonly store: StateStore;
    readonly cas: CasStore;
    readonly taskId: string;
    readonly branchId: string;
    readonly agentId: string;
    readonly policySha256: string;
    readonly config: CollaborationConfig;
    readonly now: string;
    readonly payload: unknown;
  },
  claims: readonly HandoffClaim[],
  _summary: string,
): Promise<ReconcileResult> {
  return input.store.immediate((db) => {
    const handoffId = persistHandoff(db, input, {
      claims,
      verdict: "pending",
      stageA: { mode: "brief-only", allRejected: false },
      stageB: { mode: "brief-only", ledgerWrites: 0 },
      payload: input.payload,
    });
    appendForkAudit(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      eventType: "handoff.brief_only",
      policySha256: input.policySha256,
      payload: { handoffId },
      now: input.now,
    });
    return emptyResult(handoffId, "pending", false, 0);
  });
}

function emptyResult(
  handoffId: string,
  verdict: ReconcileResult["verdict"],
  repairable: boolean,
  controlTokens: number,
): ReconcileResult {
  return {
    handoffId,
    verdict,
    systemEvent:
      handoffId.length === 0
        ? ""
        : systemEventLine({
            handoffId,
            observations: 0,
            deferred: 0,
            pending: 0,
            rejected: 0,
          }),
    observations: 0,
    assertions: 0,
    deferred: 0,
    pending: 0,
    rejected: 0,
    instructionPromotions: 0,
    blockedLaundering: 0,
    repairable,
    controlTokens,
  };
}

export function handoffDigest(payload: unknown): string {
  return sha256Text(JSON.stringify(payload));
}
