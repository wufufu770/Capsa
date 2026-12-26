import type { ApprovalDecision, ApprovalRequest } from "@capsa/shared-types";

export interface ApprovalQueueOptions {
  /** Injectable clock (ms since epoch) for TTL tests. */
  now?: () => number;
  /** Auto-deny pending requests after this many ms; 0/undefined disables timeout. */
  defaultRequestTtlMs?: number;
  /** Default session grant TTL when approving with `allow_ttl` (default 30m). */
  defaultGrantTtlMs?: number;
  maxHistory?: number;
}

export interface EnqueueOptions {
  /** Override coalescing behavior (defaults to `req.allowTtl`, i.e. safe/read requests). */
  coalesce?: boolean;
  requestTtlMs?: number;
}

export interface PendingApprovalView {
  requestId: string;
  request: ApprovalRequest;
  tag: string;
  coalescedCount: number;
  createdAtMs: number;
}

export interface ApprovalGrant {
  key: string;
  agentId: string;
  taskId: string;
  scopePattern: string;
  expiresAtMs: number;
}

export interface ApprovalHistoryEntry {
  requestId: string;
  decision: ApprovalDecision["decision"];
  reason?: string;
  tag: string;
  outcome: "resolved" | "timeout" | "cancelled";
  atMs: number;
  coalescedCount: number;
}

interface Waiter {
  requestId: string;
  resolve: (decision: ApprovalDecision) => void;
}

interface PendingEntry {
  request: ApprovalRequest;
  tag: string;
  coalesceKey: string;
  createdAtMs: number;
  waiters: Waiter[];
  coalescedCount: number;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_GRANT_TTL_MS = 30 * 60 * 1000;

/** Stable per-agent tag `[agent / branch / role]` shown in the approval queue UI. */
export function approvalTag(req: ApprovalRequest): string {
  const args = req.args ?? {};
  const branch = typeof args.branchId === "string" ? args.branchId : typeof args.branch_id === "string" ? args.branch_id : undefined;
  const role = typeof args.role === "string" ? args.role : undefined;
  const parts = [req.agentId, branch, role].filter((p): p is string => typeof p === "string" && p.length > 0);
  return `[${parts.join(" / ")}]`;
}

/**
 * Concurrent approval queue (spec §7.9):
 *  - per-agent tagging and pause state while waiting;
 *  - coalescing of consecutive same-agent safe requests;
 *  - session grants with TTL (never for dangerous ops);
 *  - deny-with-reason propagated back to the model.
 */
export class ApprovalQueue {
  private readonly pendingEntries = new Map<string, PendingEntry>();
  private readonly coalesceIndex = new Map<string, string>();
  private readonly grants = new Map<string, ApprovalGrant>();
  private readonly paused = new Set<string>();
  private readonly historyEntries: ApprovalHistoryEntry[] = [];
  private readonly now: () => number;
  private readonly defaultRequestTtlMs?: number;
  private readonly defaultGrantTtlMs: number;
  private readonly maxHistory: number;

  constructor(opts: ApprovalQueueOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.defaultRequestTtlMs = opts.defaultRequestTtlMs;
    this.defaultGrantTtlMs = opts.defaultGrantTtlMs ?? DEFAULT_GRANT_TTL_MS;
    this.maxHistory = opts.maxHistory ?? 500;
  }

  get history(): readonly ApprovalHistoryEntry[] {
    return this.historyEntries;
  }

  /** Resolve a pending approval, or return an existing TTL grant immediately. */
  enqueue(req: ApprovalRequest, opts: EnqueueOptions = {}): Promise<ApprovalDecision> {
    const nowMs = this.now();
    const grant = this.activeGrant(req.agentId, req.scopePattern, nowMs);
    if (grant) {
      return Promise.resolve({
        requestId: req.requestId,
        decision: "allow_ttl",
        ttlMs: Math.max(0, grant.expiresAtMs - nowMs),
      });
    }

    const canCoalesce = opts.coalesce ?? req.allowTtl;
    const coalesceKey = `${req.agentId}:${req.toolName}:${req.scopePattern}`;
    if (canCoalesce) {
      const existingId = this.coalesceIndex.get(coalesceKey);
      const existing = existingId ? this.pendingEntries.get(existingId) : undefined;
      if (existing) {
        existing.coalescedCount++;
        return new Promise<ApprovalDecision>((resolve) => {
          existing.waiters.push({ requestId: req.requestId, resolve });
        });
      }
    }

    return new Promise<ApprovalDecision>((resolve) => {
      const entry: PendingEntry = {
        request: req,
        tag: approvalTag(req),
        coalesceKey,
        createdAtMs: nowMs,
        waiters: [{ requestId: req.requestId, resolve }],
        coalescedCount: 1,
      };
      this.pendingEntries.set(req.requestId, entry);
      if (canCoalesce) this.coalesceIndex.set(coalesceKey, req.requestId);
      this.paused.add(req.agentId);

      const ttl = opts.requestTtlMs ?? this.defaultRequestTtlMs;
      if (ttl !== undefined && ttl > 0) {
        entry.timer = setTimeout(() => {
          this.settle(req.requestId, { requestId: req.requestId, decision: "deny", reason: "approval_timeout" }, "timeout");
        }, ttl);
      }
    });
  }

  /** Resolve a pending request with an explicit decision. */
  resolve(requestId: string, decision: ApprovalDecision): boolean {
    const entry = this.pendingEntries.get(requestId);
    if (!entry) return false;
    let effective: ApprovalDecision = { ...decision, requestId };

    if (effective.decision === "allow_ttl") {
      const ttl = effective.ttlMs ?? this.defaultGrantTtlMs;
      if (!entry.request.allowTtl || ttl <= 0) {
        // Dangerous operations may only be approved once.
        effective = { requestId, decision: "allow_once" };
      } else {
        const key = `${entry.request.agentId}:${entry.request.scopePattern}`;
        this.grants.set(key, {
          key,
          agentId: entry.request.agentId,
          taskId: entry.request.taskId,
          scopePattern: entry.request.scopePattern,
          expiresAtMs: this.now() + ttl,
        });
        effective = { ...effective, ttlMs: ttl };
      }
    }
    if (effective.decision === "deny_with_reason" && !effective.reason) {
      effective = { ...effective, reason: "denied by user" };
    }
    if (effective.decision === "deny" && effective.reason === undefined) {
      effective = { ...effective, reason: "denied by user" };
    }

    this.settle(requestId, effective, "resolved");
    return true;
  }

  approveOnce(requestId: string): boolean {
    return this.resolve(requestId, { requestId, decision: "allow_once" });
  }

  approveTtl(requestId: string, ttlMs?: number): boolean {
    return this.resolve(requestId, {
      requestId,
      decision: "allow_ttl",
      ttlMs: ttlMs ?? this.defaultGrantTtlMs,
    });
  }

  deny(requestId: string, reason = "denied by user"): boolean {
    return this.resolve(requestId, { requestId, decision: "deny", reason });
  }

  denyWithReason(requestId: string, reason: string): boolean {
    return this.resolve(requestId, { requestId, decision: "deny_with_reason", reason });
  }

  /** Deny every pending request (e.g. on cancellation). */
  cancelAll(reason = "cancelled"): number {
    const ids = [...this.pendingEntries.keys()];
    for (const id of ids) {
      this.settle(id, { requestId: id, decision: "deny", reason }, "cancelled");
    }
    return ids.length;
  }

  pending(): PendingApprovalView[] {
    return [...this.pendingEntries.values()].map((entry) => ({
      requestId: entry.request.requestId,
      request: entry.request,
      tag: entry.tag,
      coalescedCount: entry.coalescedCount,
      createdAtMs: entry.createdAtMs,
    }));
  }

  pendingForAgent(agentId: string): PendingApprovalView[] {
    return this.pending().filter((p) => p.request.agentId === agentId);
  }

  /** Agents currently paused while awaiting approval. */
  pausedAgents(): string[] {
    return [...this.paused];
  }

  activeGrant(agentId: string, scopePattern: string, nowMs: number = this.now()): ApprovalGrant | undefined {
    const key = `${agentId}:${scopePattern}`;
    const grant = this.grants.get(key);
    if (!grant) return undefined;
    if (grant.expiresAtMs <= nowMs) {
      this.grants.delete(key);
      return undefined;
    }
    return grant;
  }

  /** Revoke session grants (all, or for one agent). */
  revokeGrants(agentId?: string): number {
    let removed = 0;
    for (const [key, grant] of [...this.grants.entries()]) {
      if (agentId === undefined || grant.agentId === agentId) {
        this.grants.delete(key);
        removed++;
      }
    }
    return removed;
  }

  private settle(requestId: string, decision: ApprovalDecision, outcome: ApprovalHistoryEntry["outcome"]): void {
    const entry = this.pendingEntries.get(requestId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pendingEntries.delete(requestId);
    if (this.coalesceIndex.get(entry.coalesceKey) === requestId) {
      this.coalesceIndex.delete(entry.coalesceKey);
    }
    const agentStillWaiting = [...this.pendingEntries.values()].some((e) => e.request.agentId === entry.request.agentId);
    if (!agentStillWaiting) this.paused.delete(entry.request.agentId);

    for (const waiter of entry.waiters) {
      waiter.resolve({ ...decision, requestId: waiter.requestId });
    }
    this.historyEntries.push({
      requestId,
      decision: decision.decision,
      reason: decision.reason,
      tag: entry.tag,
      outcome,
      atMs: this.now(),
      coalescedCount: entry.coalescedCount,
    });
    if (this.historyEntries.length > this.maxHistory) {
      this.historyEntries.splice(0, this.historyEntries.length - this.maxHistory);
    }
  }
}
