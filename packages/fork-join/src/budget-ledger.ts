
/**
 * Task Budget Ledger (Capsa 2.0.1).
 *
 * The single authoritative source for a Task's TOKEN budget during delegation.
 * It is deliberately separate from:
 *  - the model context window (a per-request capacity, never a task budget);
 *  - the USD spend limits (budget.maxUsdPerTask/Day/Project, TaskBudgetGuard).
 *
 * Accounting (all units: tokens):
 *   taskRemainingTokens = taskBudgetTokens === null
 *       ? Infinity                                   (no token budget configured)
 *       : max(0, taskBudgetTokens - consumedTokens - reservedTokens)
 *
 *  - consumedTokens: provider-reported usage (input + output) of every model
 *    call of the task (Main, Branch, Stage B, compaction), seeded on resume
 *    from persisted Main usage.
 *  - reservedTokens: outstanding Branch reservations
 *    (branchBudgetTokens + stageBVerificationBudgetTokens) not yet settled.
 *  - Usage produced by a Branch (or its Stage B verification, attributed via
 *    agentId = branchId) draws down that Branch's outstanding reservation
 *    first, so it is never counted twice (once as reserved, once as consumed).
 *
 * All mutating operations are synchronous, so concurrent delegations in the
 * same process cannot interleave between the remaining-budget check and the
 * reservation (atomic reservation).
 */

export type TaskBudgetOutcome = "completed" | "failed" | "cancelled" | "timed_out";

export interface BranchReservation {
  taskId: string;
  branchId: string;
  branchBudgetTokens: number;
  stageBVerificationBudgetTokens: number;
  /** branchBudgetTokens + stageBVerificationBudgetTokens at reservation time. */
  reservedTokens: number;
  /** Portion of the reservation not yet consumed by this Branch / its Stage B. */
  outstandingTokens: number;
  /** Actual usage attributed to this Branch and its Stage B verification. */
  consumedTokens: number;
  settled: boolean;
  outcome?: TaskBudgetOutcome;
}

export type ReserveResult =
  | { ok: true; reservation: BranchReservation; taskRemainingTokens: number }
  | { ok: false; code: "budget_insufficient" | "budget_invalid"; reason: string; taskRemainingTokens: number };

export interface TaskBudgetSnapshot {
  taskId: string;
  /** null = no task token budget configured (unbounded by tokens; USD limits still apply). */
  taskBudgetTokens: number | null;
  consumedTokens: number;
  reservedTokens: number;
  taskRemainingTokens: number;
  reservations: BranchReservation[];
}

interface TaskState {
  consumedTokens: number;
  seeded: boolean;
  reservations: Map<string, BranchReservation>;
}

export function usageTokens(usage: { inputTokens?: number; outputTokens?: number } | undefined): number {
  if (!usage) return 0;
  const input = typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0;
  const output = typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0;
  return input + output;
}

/** Stage B verification budget reserved alongside a Branch (same formula as the delegation gate). */
export function stageBVerificationBudget(branchBudgetTokens: number): number {
  return Math.ceil(branchBudgetTokens * 0.08);
}

function validTokens(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
}

export class TaskBudgetLedger {
  private readonly tasks = new Map<string, TaskState>();

  /** @param taskBudgetTokens null/undefined = no task token budget configured. */
  constructor(private taskBudgetTokens: number | null = null) {
    if (taskBudgetTokens !== null && !validTokens(taskBudgetTokens)) {
      throw new Error("taskBudgetTokens must be a finite non-negative number or null");
    }
  }

  get budgetTokens(): number | null {
    return this.taskBudgetTokens;
  }

  private state(taskId: string): TaskState {
    let s = this.tasks.get(taskId);
    if (!s) {
      s = { consumedTokens: 0, seeded: false, reservations: new Map() };
      this.tasks.set(taskId, s);
    }
    return s;
  }

  /** Seed consumed tokens from persisted usage once per task (resume). */
  seedConsumed(taskId: string, tokens: number): void {
    const s = this.state(taskId);
    if (s.seeded) return;
    s.seeded = true;
    if (validTokens(tokens)) s.consumedTokens += tokens;
  }

  reservedTokens(taskId: string): number {
    let sum = 0;
    for (const r of this.state(taskId).reservations.values()) if (!r.settled) sum += r.outstandingTokens;
    return sum;
  }

  remainingTokens(taskId: string): number {
    if (this.taskBudgetTokens === null) return Number.POSITIVE_INFINITY;
    const s = this.state(taskId);
    return Math.max(0, this.taskBudgetTokens - s.consumedTokens - this.reservedTokens(taskId));
  }

  /** Atomically check and reserve branchBudgetTokens + stageBVerificationBudgetTokens. */
  reserveForBranch(input: { taskId: string; branchId: string; branchBudgetTokens: number; stageBVerificationBudgetTokens: number }): ReserveResult {
    const remaining = this.remainingTokens(input.taskId);
    if (!validTokens(input.branchBudgetTokens) || !validTokens(input.stageBVerificationBudgetTokens)) {
      return { ok: false, code: "budget_invalid", reason: "branch/stage B budget must be a finite non-negative token count", taskRemainingTokens: remaining };
    }
    const need = input.branchBudgetTokens + input.stageBVerificationBudgetTokens;
    const s = this.state(input.taskId);
    const existing = s.reservations.get(input.branchId);
    if (existing && !existing.settled) {
      return { ok: false, code: "budget_invalid", reason: "branch " + input.branchId + " already holds a reservation", taskRemainingTokens: remaining };
    }
    if (need > remaining) {
      return {
        ok: false,
        code: "budget_insufficient",
        reason: "task remaining budget " + remaining + " < branch " + input.branchBudgetTokens + " + stage B " + input.stageBVerificationBudgetTokens,
        taskRemainingTokens: remaining,
      };
    }
    const reservation: BranchReservation = {
      taskId: input.taskId,
      branchId: input.branchId,
      branchBudgetTokens: input.branchBudgetTokens,
      stageBVerificationBudgetTokens: input.stageBVerificationBudgetTokens,
      reservedTokens: need,
      outstandingTokens: need,
      consumedTokens: 0,
      settled: false,
    };
    s.reservations.set(input.branchId, reservation);
    return { ok: true, reservation: { ...reservation }, taskRemainingTokens: this.remainingTokens(input.taskId) };
  }

  /**
   * Record actual model usage. role "branch"/"stage_b" with agentId = branchId
   * draws down that Branch's outstanding reservation.
   */
  recordUsage(taskId: string, agentId: string, role: string, tokens: number): void {
    if (!validTokens(tokens) || tokens === 0) return;
    const s = this.state(taskId);
    s.consumedTokens += tokens;
    if (role === "branch" || role === "stage_b") {
      const r = s.reservations.get(agentId);
      if (r && !r.settled) {
        r.consumedTokens += tokens;
        r.outstandingTokens = Math.max(0, r.outstandingTokens - tokens);
      }
    }
  }

  /** Settle a Branch reservation: release whatever remains outstanding. Idempotent. */
  settleBranch(taskId: string, branchId: string, outcome: TaskBudgetOutcome): BranchReservation | undefined {
    const r = this.state(taskId).reservations.get(branchId);
    if (!r) return undefined;
    if (!r.settled) {
      r.settled = true;
      r.outstandingTokens = 0;
      r.outcome = outcome;
    }
    return { ...r };
  }

  /** Settle all unsettled Branch reservations for a task (e.g. task end / crash recovery). */
  settleAllForTask(taskId: string, outcome: TaskBudgetOutcome): BranchReservation[] {
    const s = this.tasks.get(taskId);
    if (!s) return [];
    const settled: BranchReservation[] = [];
    for (const r of s.reservations.values()) {
      if (!r.settled) {
        r.settled = true;
        r.outstandingTokens = 0;
        r.outcome = outcome;
        settled.push({ ...r });
      }
    }
    return settled;
  }

  snapshot(taskId: string): TaskBudgetSnapshot {
    const s = this.state(taskId);
    return {
      taskId,
      taskBudgetTokens: this.taskBudgetTokens,
      consumedTokens: s.consumedTokens,
      reservedTokens: this.reservedTokens(taskId),
      taskRemainingTokens: this.remainingTokens(taskId),
      reservations: [...s.reservations.values()].map((r) => ({ ...r })),
    };
  }
}

/** Context-window view, kept separate from the task budget. Units: tokens. */
export interface ContextWindowView {
  modelContextWindowTokens: number;
  contextUsedTokens: number;
  contextRemainingTokens: number;
}

export function contextWindowView(modelContextWindowTokens: number, contextUsedTokens: number): ContextWindowView {
  const win = validTokens(modelContextWindowTokens) ? modelContextWindowTokens : 0;
  const used = validTokens(contextUsedTokens) ? contextUsedTokens : 0;
  return { modelContextWindowTokens: win, contextUsedTokens: used, contextRemainingTokens: Math.max(0, win - used) };
}
