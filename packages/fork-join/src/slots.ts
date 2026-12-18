import { randomBytes } from "node:crypto";
import type { SqliteHandle } from "@capsa/state-store";
import { appendForkAudit } from "./audit.js";
import type { CollaborationConfig } from "./types.js";

export interface TaskBudgetRow {
  readonly status: string;
  readonly constraints_version: number;
  readonly ledger_version: number;
  readonly breaker_tripped: number;
  readonly spawns_used: number;
  readonly max_spawns: number;
}

export interface SlotRow {
  readonly slot_id: string;
  readonly task_id: string;
  readonly spawn_seq: number;
  readonly branch_id: string;
  readonly branch_kind: string;
  readonly status: string;
  readonly basis_constraints_v: number;
  readonly basis_snapshot_id: string | null;
  readonly capsule_artifact_id: string | null;
  readonly created_at: string;
  readonly released_at: string | null;
}

const RELEASE_STATUS: Record<string, "completed" | "cancelled" | "failed" | "timed_out"> = {
  completed: "completed",
  cancelled: "cancelled",
  failed: "failed",
  budget_exhausted: "timed_out",
  hard_stale: "cancelled",
};

export function taskBudget(db: SqliteHandle, taskId: string): TaskBudgetRow | undefined {
  return db
    .prepare(
      `SELECT status, constraints_version, ledger_version, breaker_tripped, spawns_used, max_spawns
       FROM tasks WHERE task_id = ?`,
    )
    .get(taskId) as TaskBudgetRow | undefined;
}

export function liveBranchCount(db: SqliteHandle, taskId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM slots WHERE task_id = ? AND released_at IS NULL")
    .get(taskId) as { n: number };
  return row.n;
}

export function listSlots(db: SqliteHandle, taskId: string): SlotRow[] {
  return db
    .prepare("SELECT * FROM slots WHERE task_id = ? ORDER BY spawn_seq ASC")
    .all(taskId) as SlotRow[];
}

export interface AllocateInput {
  readonly taskId: string;
  readonly agentId: string;
  readonly policySha256: string;
  readonly now: string;
  readonly config: CollaborationConfig;
  readonly constraintsVersion: number;
  readonly snapshotId: string;
  readonly capsuleId: string;
  readonly requester: "main" | "branch";
}

export type AllocateResult =
  | {
      readonly ok: true;
      readonly slotId: string;
      readonly branchId: string;
      readonly spawnSeq: number;
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

/**
 * Slot check, insert, spawn increment, and audit share one transaction.
 * The caller must already be inside `StateStore.immediate`.
 */
export function allocateSlot(db: SqliteHandle, input: AllocateInput): AllocateResult {
  const deny = (reason: string, message: string): AllocateResult => {
    appendForkAudit(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      eventType: "slot.deny",
      policySha256: input.policySha256,
      payload: { reason, message },
      now: input.now,
    });
    return { ok: false, reason, message };
  };
  if (input.requester !== "main") return deny("not_main", "Only the main agent can delegate.");
  const task = taskBudget(db, input.taskId);
  if (!task) return deny("missing_task", "Task was not found.");
  if (task.status === "quarantined") return deny("quarantined", "Task is quarantined.");
  if (task.breaker_tripped === 1) return deny("breaker", "The delegation breaker is open.");
  if (task.spawns_used >= input.config.maxSpawnsPerTask || task.spawns_used >= task.max_spawns) {
    return deny("spawn_budget", "The spawn budget is exhausted.");
  }
  const live = liveBranchCount(db, input.taskId);
  if (live + 1 >= input.config.maxLiveAgents) {
    return deny("slot_exhausted", "No concurrent slot is free.");
  }
  const seqRow = db
    .prepare("SELECT COALESCE(MAX(spawn_seq), 0) + 1 AS seq FROM slots WHERE task_id = ?")
    .get(input.taskId) as { seq: number };
  const slotId = `slot_${randomBytes(4).toString("hex")}`;
  const branchId = `br_${seqRow.seq}_${randomBytes(3).toString("hex")}`;
  db.prepare(
    `INSERT INTO slots (
      slot_id, task_id, spawn_seq, branch_id, branch_kind, status,
      basis_constraints_v, basis_snapshot_id, capsule_artifact_id, created_at, released_at
    ) VALUES (?, ?, ?, ?, 'readonly', 'running', ?, ?, ?, ?, NULL)`,
  ).run(
    slotId,
    input.taskId,
    seqRow.seq,
    branchId,
    input.constraintsVersion,
    input.snapshotId,
    input.capsuleId,
    input.now,
  );
  db.prepare(
    "UPDATE tasks SET spawns_used = spawns_used + 1, updated_at = ? WHERE task_id = ?",
  ).run(input.now, input.taskId);
  appendForkAudit(db, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "slot.allocate",
    policySha256: input.policySha256,
    payload: { slotId, branchId, spawnSeq: seqRow.seq, branchKind: "readonly" },
    now: input.now,
  });
  return { ok: true, slotId, branchId, spawnSeq: seqRow.seq };
}

export function releaseSlot(
  db: SqliteHandle,
  input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly branchId: string;
    readonly reason: string;
    readonly policySha256: string;
    readonly now: string;
  },
): void {
  const status = RELEASE_STATUS[input.reason] ?? "failed";
  db.prepare(
    "UPDATE slots SET status = ?, released_at = ? WHERE branch_id = ? AND released_at IS NULL",
  ).run(status, input.now, input.branchId);
  db.prepare("UPDATE tasks SET updated_at = ? WHERE task_id = ?").run(input.now, input.taskId);
  appendForkAudit(db, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "slot.release",
    policySha256: input.policySha256,
    payload: { branchId: input.branchId, reason: input.reason, status },
    now: input.now,
  });
}

export function refreshBreaker(
  db: SqliteHandle,
  input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly policySha256: string;
    readonly now: string;
    readonly config: CollaborationConfig;
  },
): boolean {
  const task = taskBudget(db, input.taskId);
  if (task?.breaker_tripped === 1) return true;
  const reset = db
    .prepare(
      `SELECT created_at FROM audit
       WHERE task_id = ? AND event_type = 'breaker.reset'
       ORDER BY audit_seq DESC LIMIT 1`,
    )
    .get(input.taskId) as { created_at: string } | undefined;
  const since = reset?.created_at ?? "";
  const handoffs = db
    .prepare(
      `SELECT stage_a_json, created_at FROM handoffs
       WHERE task_id = ? AND created_at >= ?
       ORDER BY created_at ASC, handoff_id ASC`,
    )
    .all(input.taskId, since) as Array<{ stage_a_json: string | null; created_at: string }>;
  let rejectStreak = 0;
  for (const row of handoffs) {
    const parsed = parseStage(row.stage_a_json);
    if (parsed.allRejected) rejectStreak += 1;
    else rejectStreak = 0;
  }
  const releases = db
    .prepare(
      `SELECT payload_json, created_at FROM audit
       WHERE task_id = ? AND event_type = 'slot.release' AND created_at >= ?
       ORDER BY audit_seq ASC`,
    )
    .all(input.taskId, since) as Array<{ payload_json: string; created_at: string }>;
  let rebaseStreak = 0;
  for (const row of releases) {
    const payload = JSON.parse(row.payload_json) as { reason?: string };
    if (payload.reason === "hard_stale") rebaseStreak += 1;
    else rebaseStreak = 0;
  }
  const trip =
    rejectStreak >= input.config.consecutiveRejects ||
    rebaseStreak >= input.config.consecutiveRebases;
  if (!trip) return false;
  db.prepare("UPDATE tasks SET breaker_tripped = 1, updated_at = ? WHERE task_id = ?").run(
    input.now,
    input.taskId,
  );
  appendForkAudit(db, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "breaker.trip",
    policySha256: input.policySha256,
    payload: { rejectStreak, rebaseStreak, onTrip: "disable_new_spawns" },
    now: input.now,
  });
  return true;
}

function parseStage(json: string | null): { allRejected: boolean } {
  if (!json) return { allRejected: false };
  try {
    const parsed = JSON.parse(json) as { allRejected?: boolean };
    return { allRejected: parsed.allRejected === true };
  } catch {
    return { allRejected: false };
  }
}

export function resetBreakerRecord(
  db: SqliteHandle,
  input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly policySha256: string;
    readonly now: string;
  },
): void {
  db.prepare("UPDATE tasks SET breaker_tripped = 0, updated_at = ? WHERE task_id = ?").run(
    input.now,
    input.taskId,
  );
  appendForkAudit(db, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "breaker.reset",
    policySha256: input.policySha256,
    payload: { command: "breaker reset" },
    now: input.now,
  });
}
