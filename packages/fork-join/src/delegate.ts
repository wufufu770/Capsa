import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { estimateTokens, type ToolDefinition, type ToolExecContext } from "@capsa/shared-types";
import {
  type CasStore,
  insertArtifact,
  listLedgerAll,
  parseDependsOnJson,
  parseEvidencePinsJson,
  type StateStore,
} from "@capsa/state-store";
import { appendForkAudit } from "./audit.js";
import { ReadonlyBranchSession } from "./branch.js";
import { assembleCapsule, historyLeak } from "./capsule.js";
import { collaborationConfig } from "./config.js";
import { evaluateGate } from "./gate.js";
import { expandReadSet, materializeSubset, redactedMap } from "./read-set.js";
import { reconcileHandoff } from "./reconcile.js";
import { allocateSlot, liveBranchCount, refreshBreaker, releaseSlot, taskBudget } from "./slots.js";
import type {
  BranchSandbox,
  CapsuleDecision,
  CapsuleFact,
  CollaborationConfig,
  DelegateRequest,
  StageBModel,
} from "./types.js";

export interface DelegateInput {
  readonly store: StateStore;
  readonly cas: CasStore;
  readonly sandbox: BranchSandbox;
  readonly taskId: string;
  readonly agentId: string;
  readonly requester: "main" | "branch";
  readonly delegate: DelegateRequest;
  readonly workspaceRoot: string;
  readonly snapshotParent: string;
  readonly l0: string;
  readonly pasteRefs?: readonly string[];
  readonly mainHistory: readonly string[];
  readonly window: number;
  readonly taskTokenBudget: number;
  readonly taskTokensRemaining: number;
  readonly spawnTokensSpent: number;
  readonly userDelegationIntent: boolean;
  readonly policySha256: string;
  readonly now: string;
  readonly config?: CollaborationConfig;
  readonly denyPaths?: readonly string[];
  readonly restrictedPaths?: readonly string[];
  readonly egressClass?: "local" | "private_enterprise" | "public_cloud";
  readonly stageB?: StageBModel | null;
  readonly mode?: "full" | "brief-only";
  readonly mainBudgetTokens?: number;
}

export type DelegateResult =
  | {
      readonly ok: true;
      readonly branchId: string;
      readonly capsuleId: string;
      readonly snapshotId: string;
      readonly capsuleTokens: number;
      readonly session: ReadonlyBranchSession;
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export async function delegateReadOnly(input: DelegateInput): Promise<DelegateResult> {
  const config = input.config ?? collaborationConfig();
  if (input.requester !== "main") {
    return deny(input, "not_main", "Only the main agent can delegate.");
  }
  ensureSnapshotParent(input.snapshotParent);
  const expanded = expandReadSet({
    workspaceRoot: input.workspaceRoot,
    readSet: input.delegate.readSet,
    ...(input.denyPaths === undefined ? {} : { denyPaths: input.denyPaths }),
    ...(input.restrictedPaths === undefined ? {} : { restrictedPaths: input.restrictedPaths }),
    ...(input.egressClass === undefined ? {} : { egressClass: input.egressClass }),
    window: input.window,
  });
  const ledger = await input.store.immediate((db) => listLedgerAll(db, input.taskId));
  const decisions = ledger.filter((row) => row.trust_class === "D").map((row) => toDecision(row));
  const facts = ledger.filter((row) => row.trust_class === "F").map((row) => toFact(row));
  const budget = await input.store.immediate((db) => taskBudget(db, input.taskId));
  const live = await input.store.immediate((db) => liveBranchCount(db, input.taskId));
  if (!expanded.ok) return deny(input, expanded.reason, expanded.message);
  const gate = evaluateGate({
    config,
    requester: input.requester,
    delegate: input.delegate,
    explorationTokens: expanded.explorationTokens,
    window: input.window,
    l0: input.l0,
    decisions,
    expandedFiles: expanded.files.length,
    readSetDenied: false,
    userDelegationIntent: input.userDelegationIntent,
    taskTokensRemaining: input.taskTokensRemaining,
    spawnTokensSpent: input.spawnTokensSpent,
    taskTokenBudget: input.taskTokenBudget,
    liveBranches: live,
    spawnsUsed: budget?.spawns_used ?? 0,
    breakerTripped: budget?.breaker_tripped === 1,
  });
  if (!gate.ok) return deny(input, gate.reason, gate.message);
  const snapshotId = `snap_${randomBytes(4).toString("hex")}`;
  const capsuleId = `cap_${randomBytes(4).toString("hex")}`;
  const directory = join(input.snapshotParent, snapshotId);
  const manifest = materializeSubset(directory, snapshotId, expanded.files);
  const built = assembleCapsule({
    capsuleId,
    snapshotId,
    ledgerVersion: budget?.ledger_version ?? 0,
    constraintsVersion: budget?.constraints_version ?? 1,
    l0: input.l0,
    pasteRefs: input.pasteRefs ?? [],
    decisions,
    facts,
    manifest: expanded.files.map((file) => ({
      artifactId: snapshotId,
      locator: file.relativePath,
      summary: file.relativePath,
      tags: [],
      tokenEstimate: estimateTokens(file.text),
      sensitivity: "normal" as const,
    })),
    delegate: input.delegate,
    window: input.window,
  });
  if (!built.ok) {
    rmSync(directory, { recursive: true, force: true });
    return deny(input, built.reason, built.message);
  }
  const leak = historyLeak(built.capsule, input.mainHistory);
  if (leak) {
    rmSync(directory, { recursive: true, force: true });
    return deny(input, "history_leak", "Capsule refused main history.");
  }
  const capsuleBytes = Buffer.from(JSON.stringify(built.capsule));
  const capsuleStored = input.cas.put(capsuleBytes);
  const manifestStored = input.cas.put(
    Buffer.from(
      JSON.stringify({
        snapshotId,
        files: expanded.files.map((file) => ({
          path: file.relativePath,
          sha256: file.sha256,
          lineCount: file.lineCount,
          redactedLines: file.redactedLines,
        })),
      }),
    ),
  );
  const allocated = await input.store.immediate((db) => {
    insertArtifact(db, {
      artifactId: snapshotId,
      taskId: input.taskId,
      kind: "subset_snapshot",
      sha256: manifestStored.sha256,
      byteSize: manifestStored.byteSize,
      trustClass: "L3",
      taintLevel: expanded.files.some((file) => file.redactedLines.length > 0)
        ? "internal"
        : "none",
      taintSources: [],
      origin: "read_set",
      now: input.now,
    });
    insertArtifact(db, {
      artifactId: capsuleId,
      taskId: input.taskId,
      kind: "other",
      sha256: capsuleStored.sha256,
      byteSize: capsuleStored.byteSize,
      trustClass: "L3",
      taintLevel: "none",
      taintSources: [],
      origin: "capsule",
      now: input.now,
    });
    return allocateSlot(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      policySha256: input.policySha256,
      now: input.now,
      config,
      constraintsVersion: budget?.constraints_version ?? 1,
      snapshotId,
      capsuleId,
      requester: input.requester,
    });
  });
  if (!allocated.ok) {
    rmSync(directory, { recursive: true, force: true });
    return allocated;
  }
  input.sandbox.registerSnapshot(snapshotId, manifest.root, redactedMap(expanded.files));
  const handle = await input.sandbox.prepare({
    taskId: input.taskId,
    agentId: allocated.branchId,
    workspaceRoot: manifest.root,
    mode: "plan",
    readOnly: true,
    maxOutputBytes: 10 * 1024 * 1024,
    network: "deny",
  });
  const files = new Map(
    expanded.files.map((file) => [file.relativePath, { lineCount: file.lineCount }]),
  );
  const session = new ReadonlyBranchSession(
    input.sandbox,
    handle,
    manifest.root,
    files,
    new Map(),
    async (payload) => {
      const result = await reconcileHandoff({
        store: input.store,
        cas: input.cas,
        sandbox: input.sandbox,
        taskId: input.taskId,
        branchId: allocated.branchId,
        agentId: input.agentId,
        policySha256: input.policySha256,
        payload,
        mode: input.mode ?? "full",
        files: expanded.files,
        snapshotId,
        capsuleItems: built.capsule.capsuleItems,
        criticalScope: input.delegate.criticalScope,
        l0: input.l0,
        stageB: input.stageB ?? null,
        mainBudgetTokens: input.mainBudgetTokens ?? input.taskTokenBudget,
        config,
        now: input.now,
      });
      return {
        ok: !result.repairable,
        message: result.systemEvent,
        repairable: result.repairable,
      };
    },
  );
  return {
    ok: true,
    branchId: allocated.branchId,
    capsuleId,
    snapshotId,
    capsuleTokens: built.capsule.tokenEstimate.total,
    session,
  };
}

export async function releaseBranch(
  store: StateStore,
  input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly branchId: string;
    readonly reason: string;
    readonly policySha256: string;
    readonly now: string;
    readonly config?: CollaborationConfig;
  },
): Promise<void> {
  const config = input.config ?? collaborationConfig();
  await store.immediate((db) => {
    releaseSlot(db, input);
    refreshBreaker(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      policySha256: input.policySha256,
      now: input.now,
      config,
    });
  });
}

async function deny(
  input: DelegateInput,
  reason: string,
  message: string,
): Promise<DelegateResult> {
  await input.store.immediate((db) => {
    appendForkAudit(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      eventType: "slot.deny",
      policySha256: input.policySha256,
      payload: { reason, message },
      now: input.now,
    });
  });
  return { ok: false, reason, message };
}

function toDecision(row: {
  item_id: string;
  kind: string;
  text_content: string;
  rev: number;
  status: string;
}): CapsuleDecision {
  const kind = row.kind === "constraint" ? "constraint" : "decision";
  const status =
    row.status === "active" ||
    row.status === "needs_reverify" ||
    row.status === "superseded" ||
    row.status === "revoked"
      ? row.status
      : "active";
  return { itemId: row.item_id, kind, text: row.text_content, rev: row.rev, status };
}

function toFact(row: {
  item_id: string;
  kind: string;
  text_content: string;
  evidence_pins_json: string;
  depends_on_json: string;
  rev: number;
  status: string;
  created_at: string;
}): CapsuleFact {
  const kind = row.kind === "assertion" ? "assertion" : "observation";
  const status =
    row.status === "active" ||
    row.status === "needs_reverify" ||
    row.status === "superseded" ||
    row.status === "revoked"
      ? row.status
      : "active";
  return {
    itemId: row.item_id,
    kind,
    claim: row.text_content,
    pins: parseEvidencePinsJson(row.evidence_pins_json),
    origin: "ledger",
    dependsOn: parseDependsOnJson(row.depends_on_json),
    rev: row.rev,
    status,
    createdAt: row.created_at,
  };
}

export function delegationTool(
  run: (args: Record<string, unknown>, ctx: ToolExecContext) => Promise<unknown>,
): ToolDefinition {
  return {
    name: "delegate",
    description:
      "Ask for one read-only branch. write_set must be empty. The branch cannot delegate.",
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      required: ["objective", "brief", "read_set"],
      properties: {
        objective: { type: "string" },
        brief: { type: "string" },
        deliverables: { type: "array", items: { type: "string" } },
        prohibitions: { type: "array", items: { type: "string" } },
        read_set: { type: "array", items: { type: "string" } },
        write_set: { type: "array", items: { type: "string" }, maxItems: 0 },
        critical_scope: { type: "array", items: { type: "string" } },
        include_fact_ids: { type: "array", items: { type: "string" } },
        capsule_budget_tokens: { type: "integer" },
        budget_tokens: { type: "integer" },
      },
    },
    idempotencyClass: "pure_read",
    requiresWriteLock: false,
    allowedInPlanMode: true,
    allowedInReadonlyBranch: false,
    execute: (ctx, args) => run(args, ctx),
  };
}

export function ensureSnapshotParent(parent: string): void {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
}
