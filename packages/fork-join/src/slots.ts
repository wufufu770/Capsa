import type { DatabaseSync, StatementSync } from "node:sqlite";
import { canonicalJson, sha256Hex } from "@capsa/state-store";
import type { StateStore, SlotRow } from "@capsa/state-store";
import { clampMaxLiveAgents, DEFAULT_MAX_LIVE_AGENTS } from "@capsa/shared-types";
import { GENESIS_HASH } from "./audit.ts";

/**
 * Slot Manager + Delegation Circuit Breaker (spec §3.1, §3.4, §7.10).
 *
 * Two separate budgets:
 *  - concurrent slots : live slots (branches) + Main <= max_live_agents;
 *                       released on completion and reusable
 *  - spawn budget     : tasks.spawns_used <= tasks.max_spawns; never refunded
 *
 * Allocation, spawn-budget increment and audit are written in ONE SQLite
 * transaction so the ledger and audit chain can never diverge.
 */
export interface SlotConfig {
  maxLiveAgents: number;
  consecutiveRejects: number;
  consecutiveRebases: number;
}

export const DEFAULT_SLOT_CONFIG: SlotConfig = { maxLiveAgents: DEFAULT_MAX_LIVE_AGENTS, consecutiveRejects: 2, consecutiveRebases: 2 };

export interface AllocateSlotInput {
  taskId: string;
  branchId: string;
  branchKind: "readonly" | "write" | "reviewer";
  basisConstraintsV: number;
  basisSnapshotId?: string;
  capsuleArtifactId?: string;
  agentId?: string;
}

export type AllocateSlotResult =
  | { ok: true; slot: SlotRow }
  | { ok: false; code: "circuit_breaker_tripped" | "no_free_slot" | "spawn_budget_exhausted" | "task_not_found"; reason: string };

export type ReleaseStatus = "completed" | "cancelled" | "failed" | "timed_out";

interface SlotTaskRow {
  status: string;
  max_spawns: number;
  spawns_used: number;
  breaker_tripped: number;
}

export class SlotManager {
  private readonly config: SlotConfig;
  private readonly breaker = new Map<string, { rejects: number; rebases: number }>();
  /** Warnings produced when the configured maxLiveAgents was clamped. */
  readonly configWarnings: readonly string[];

  constructor(
    private readonly store: StateStore,
    config: Partial<SlotConfig> = {},
  ) {
    const merged = { ...DEFAULT_SLOT_CONFIG, ...config };
    // Hard safety limit: constructor input (runtime overrides included) can
    // never exceed 3 live agents (Main included) and never drop below 1.
    const clamp = clampMaxLiveAgents(merged.maxLiveAgents, "SlotManager");
    this.config = { ...merged, maxLiveAgents: clamp.value };
    this.configWarnings = clamp.warning ? [clamp.warning] : [];
  }

  get maxLiveAgents(): number {
    return this.config.maxLiveAgents;
  }

  /** Live branches (allocated/running). Main is counted separately. */
  liveBranchCount(taskId: string): number {
    return this.store.read((db) => {
      const row = db.prepare("SELECT COUNT(*) AS c FROM slots WHERE task_id=? AND status IN ('allocated','running')").get(taskId) as { c: number };
      return row.c;
    });
  }

  /** Live agents INCLUDING Main. */
  usedLiveAgents(taskId: string): number {
    return 1 + this.liveBranchCount(taskId);
  }

  list(taskId: string): SlotRow[] {
    return this.store.read((db) => db.prepare("SELECT * FROM slots WHERE task_id=? ORDER BY spawn_seq").all(taskId) as unknown as SlotRow[]);
  }

  isBreakerTripped(taskId: string): boolean {
    return this.store.read((db) => {
      const row = db.prepare("SELECT breaker_tripped FROM tasks WHERE task_id=?").get(taskId) as { breaker_tripped: number } | undefined;
      return row?.breaker_tripped === 1;
    });
  }

  private auditTx(db: DatabaseSync, input: { taskId: string; agentId: string; eventType: string; payload: unknown; ts: string }): void {
    const last = db.prepare("SELECT row_hash FROM audit WHERE task_id=? ORDER BY audit_seq DESC LIMIT 1").get(input.taskId) as
      | { row_hash: string }
      | undefined;
    const prev = last?.row_hash ?? GENESIS_HASH;
    const policy = "0".repeat(64);
    const payloadJson = canonicalJson(input.payload);
    const rowHash = sha256Hex([prev, input.taskId, input.agentId, input.eventType, policy, payloadJson, input.ts].join("\n"));
    (db.prepare(
      "INSERT INTO audit (task_id,agent_id,event_type,policy_sha256,payload_json,prev_hash,row_hash,created_at) VALUES (?,?,?,?,?,?,?,?)",
    ) as StatementSync).run(input.taskId, input.agentId, input.eventType, policy, payloadJson, prev, rowHash, input.ts);
  }

  async allocate(input: AllocateSlotInput): Promise<AllocateSlotResult> {
    const ts = this.store.timestamp();
    return this.store.write((db) => {
      const task = db.prepare("SELECT status,max_spawns,spawns_used,breaker_tripped FROM tasks WHERE task_id=?").get(input.taskId) as
        | SlotTaskRow
        | undefined;
      const deny = (
        code: "circuit_breaker_tripped" | "no_free_slot" | "spawn_budget_exhausted" | "task_not_found",
        reason: string,
      ): AllocateSlotResult => {
        this.auditTx(db, {
          taskId: input.taskId,
          agentId: "slot_manager",
          eventType: "slot.deny",
          payload: { code, reason, branch_id: input.branchId },
          ts,
        });
        return { ok: false, code, reason };
      };
      if (!task) return { ok: false, code: "task_not_found", reason: `task ${input.taskId} not found` };
      if (task.breaker_tripped === 1) return deny("circuit_breaker_tripped", "delegation circuit breaker is tripped for this task");

      const live = db.prepare("SELECT COUNT(*) AS c FROM slots WHERE task_id=? AND status IN ('allocated','running')").get(input.taskId) as { c: number };
      // Main itself occupies one of the max_live_agents slots.
      if (live.c + 1 >= this.config.maxLiveAgents) {
        return deny("no_free_slot", `live agents ${live.c + 1}/${this.config.maxLiveAgents}; no free slot`);
      }
      if (task.spawns_used >= task.max_spawns) {
        return deny("spawn_budget_exhausted", `spawn budget exhausted (${task.spawns_used}/${task.max_spawns})`);
      }

      const seqRow = db.prepare("SELECT COALESCE(MAX(spawn_seq),0) AS m FROM slots WHERE task_id=?").get(input.taskId) as { m: number };
      const spawnSeq = seqRow.m + 1;
      const slotId = `slot_${input.branchId}`;
      db.prepare(
        `INSERT INTO slots (slot_id,task_id,spawn_seq,branch_id,branch_kind,status,basis_constraints_v,basis_snapshot_id,capsule_artifact_id,created_at)
         VALUES (?,?,?,?,?,'allocated',?,?,?,?)`,
      ).run(
        slotId,
        input.taskId,
        spawnSeq,
        input.branchId,
        input.branchKind,
        input.basisConstraintsV,
        input.basisSnapshotId ?? null,
        input.capsuleArtifactId ?? null,
        ts,
      );
      db.prepare("UPDATE tasks SET spawns_used = spawns_used + 1, updated_at = ? WHERE task_id = ?").run(ts, input.taskId);
      this.auditTx(db, {
        taskId: input.taskId,
        agentId: input.agentId ?? "slot_manager",
        eventType: "slot.allocate",
        payload: { branch_id: input.branchId, spawn_seq: spawnSeq, branch_kind: input.branchKind },
        ts,
      });
      const slot = db.prepare("SELECT * FROM slots WHERE slot_id=?").get(slotId) as unknown as SlotRow;
      return { ok: true, slot };
    });
  }

  /**
   * Release a live slot into a terminal status. Idempotent: if the slot does
   * not exist or is already in a terminal status, this is a no-op and returns false.
   */
  async release(branchId: string, status: ReleaseStatus): Promise<boolean> {
    const ts = this.store.timestamp();
    return this.store.write((db) => {
      const slot = db
        .prepare("SELECT * FROM slots WHERE branch_id=? AND status IN ('allocated','running')")
        .get(branchId) as unknown as SlotRow | undefined;
      if (!slot) return false;
      const res = db
        .prepare("UPDATE slots SET status=?, released_at=COALESCE(released_at, ?) WHERE branch_id=? AND status IN ('allocated','running')")
        .run(status, ts, branchId);
      if (Number(res.changes) === 0) return false;
      this.auditTx(db, {
        taskId: slot.task_id,
        agentId: "slot_manager",
        eventType: "slot.release",
        payload: { branch_id: branchId, status },
        ts,
      });
      return true;
    });
  }

  /**
   * Reclaim all live (allocated/running) slots for a task (e.g. on task end or
   * crash recovery). Runs in a single SQLite transaction and audits every reclaimed slot.
   */
  async reclaimLiveSlots(taskId: string, status: ReleaseStatus, reason: string): Promise<string[]> {
    const ts = this.store.timestamp();
    return this.store.write((db) => {
      const liveRows = db
        .prepare("SELECT * FROM slots WHERE task_id=? AND status IN ('allocated','running') ORDER BY spawn_seq")
        .all(taskId) as unknown as SlotRow[];
      if (liveRows.length === 0) return [];
      const stmt = db.prepare(
        "UPDATE slots SET status=?, released_at=COALESCE(released_at, ?) WHERE slot_id=? AND status IN ('allocated','running')",
      );
      const reclaimed: string[] = [];
      for (const row of liveRows) {
        const res = stmt.run(status, ts, row.slot_id);
        if (Number(res.changes) > 0) {
          reclaimed.push(row.branch_id);
          this.auditTx(db, {
            taskId,
            agentId: "slot_manager",
            eventType: "slot.release",
            payload: { branch_id: row.branch_id, status, reclaimed: true, reason },
            ts,
          });
        }
      }
      return reclaimed;
    });
  }

  async setStatus(branchId: string, status: "allocated" | "running"): Promise<boolean> {
    return this.store.write((db) => {
      const res = db
        .prepare("UPDATE slots SET status=? WHERE branch_id=? AND status IN ('allocated','running')")
        .run(status, branchId);
      return Number(res.changes) > 0;
    });
  }

  /**
   * Record one handoff outcome for the task's circuit breaker (spec §3.4).
   *  - all_rejected : every claim rejected / auto-rejected
   *  - hard_stale   : branch cancelled because constraints_version changed
   *  - resolved     : anything else (resets consecutive counters)
   */
  async recordOutcome(taskId: string, outcome: "all_rejected" | "hard_stale" | "resolved"): Promise<{ breakerTripped: boolean; consecutiveRejects: number; consecutiveRebases: number }> {
    const cur = this.breaker.get(taskId) ?? { rejects: 0, rebases: 0 };
    if (outcome === "all_rejected") {
      cur.rejects += 1;
      cur.rebases = 0;
    } else if (outcome === "hard_stale") {
      cur.rebases += 1;
      cur.rejects = 0;
    } else {
      cur.rejects = 0;
      cur.rebases = 0;
    }
    this.breaker.set(taskId, cur);
    const trip =
      outcome === "all_rejected"
        ? cur.rejects >= this.config.consecutiveRejects
        : outcome === "hard_stale"
          ? cur.rebases >= this.config.consecutiveRebases
          : false;
    if (trip) await this.tripBreaker(taskId, outcome);
    return { breakerTripped: trip || this.isBreakerTripped(taskId), consecutiveRejects: cur.rejects, consecutiveRebases: cur.rebases };
  }

  async tripBreaker(taskId: string, cause: string): Promise<void> {
    const ts = this.store.timestamp();
    await this.store.write((db) => {
      db.prepare("UPDATE tasks SET breaker_tripped = 1, updated_at = ? WHERE task_id = ?").run(ts, taskId);
      this.auditTx(db, {
        taskId,
        agentId: "slot_manager",
        eventType: "breaker.trip",
        payload: { cause, on_trip: "disable_new_spawns" },
        ts,
      });
    });
  }

  async resetBreaker(taskId: string): Promise<void> {
    const ts = this.store.timestamp();
    this.breaker.delete(taskId);
    await this.store.write((db) => {
      db.prepare("UPDATE tasks SET breaker_tripped = 0, updated_at = ? WHERE task_id = ?").run(ts, taskId);
      this.auditTx(db, { taskId, agentId: "user", eventType: "breaker.reset", payload: {}, ts });
    });
  }

  consecutive(taskId: string): { rejects: number; rebases: number } {
    return this.breaker.get(taskId) ?? { rejects: 0, rebases: 0 };
  }
}
