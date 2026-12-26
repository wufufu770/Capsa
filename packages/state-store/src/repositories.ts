import type { StatementSync } from "node:sqlite";
import type {
  HandoffClaim,
  HandoffVerdict,
  Impact,
  LedgerItem,
  LedgerKind,
  LedgerStatus,
  ImageAttachment,
  MessageContentPart,
  MessageRole,
  PolicyDecision,
  TaintLevel,
  TaskStatus,
  ToolCallStatus,
  TrustClass,
} from "@capsa/shared-types";
import { canonicalJson } from "./util.ts";
import type { StateStore } from "./store.ts";

// ---------------------------------------------------------------------------
// Row types (mirror the 12-table DDL exactly)
// ---------------------------------------------------------------------------

export interface TaskRow {
  task_id: string;
  title: string;
  workspace_realpath: string;
  workspace_dev: number;
  workspace_ino: number;
  user_goal: string;
  mode: "plan" | "exec";
  status: TaskStatus;
  security_badge: "Native Secure" | "External Isolated" | "Limited";
  constraints_version: number;
  ledger_version: number;
  breaker_tripped: number;
  max_spawns: number;
  spawns_used: number;
  total_cost_usd: number;
  /** Latest structured failure summary, populated when a run ends unsuccessfully. */
  failure_code: string | null;
  failure_message: string | null;
  failed_tool: string | null;
  /** JSON array of authorized network targets (domains / IPs / CIDR). */
  scope_json: string;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  message_id: string;
  task_id: string;
  agent_id: string;
  parent_message_id: string | null;
  seq: number;
  role: MessageRole;
  trust_class: TrustClass;
  taint_level: TaintLevel;
  taint_sources_json: string;
  content_text: string | null;
  content_artifact_id: string | null;
  provider_id: string | null;
  model_id: string | null;
  egress_class: "local" | "private_enterprise" | "public_cloud" | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  retry_tokens: number;
  cost_usd: number;
  is_active_branch: number;
  /** Tool-call correlation so a resumed conversation can pair calls and results. */
  tool_call_id: string | null;
  tool_name: string | null;
  /** JSON-serialized array of assistant tool calls ({ id, name, args }). */
  tool_calls_json: string | null;
  /** Provider reasoning block, kept for the next turn's context. */
  reasoning: string | null;
  /** JSON-serialized array of structured MessageContentPart (text + CAS image refs, never base64). */
  content_parts_json?: string | null;
  created_at: string;
}

export interface ImageAttachmentRow {
  attachment_id: string;
  task_id: string;
  message_id: string | null;
  artifact_id: string;
  mime_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  source_path: string | null;
  created_at: number;
}

export interface ToolCallRow {
  call_id: string;
  task_id: string;
  agent_id: string;
  call_seq: number;
  idempotency_key: string;
  idempotency_class: "pure_read" | "locally_idempotent" | "externally_idempotent" | "non_idempotent";
  tool_name: string;
  args_json: string;
  status: ToolCallStatus;
  deny_reason: string | null;
  result_artifact_id: string | null;
  taint_level: TaintLevel;
  started_at: string;
  finished_at: string | null;
}

export interface AuditRow {
  audit_seq?: number;
  task_id: string;
  agent_id: string;
  event_type: string;
  policy_sha256: string;
  payload_json: string;
  prev_hash: string;
  row_hash: string;
  created_at: string;
}

export interface GrantRow {
  grant_id: string;
  task_id: string;
  agent_id: string;
  scope_pattern: string;
  action_kind: string;
  decision: PolicyDecision | "allow_once" | "allow_ttl" | "deny_with_reason";
  reason: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface CheckpointRow {
  checkpoint_id: string;
  task_id: string;
  call_id: string | null;
  git_ref: string | null;
  files_manifest_json: string;
  created_at: string;
}

export interface SlotRow {
  slot_id: string;
  task_id: string;
  spawn_seq: number;
  branch_id: string;
  branch_kind: "readonly" | "write" | "reviewer";
  status: "allocated" | "running" | "completed" | "cancelled" | "failed" | "timed_out";
  basis_constraints_v: number;
  basis_snapshot_id: string | null;
  capsule_artifact_id: string | null;
  created_at: string;
  released_at: string | null;
}

export interface LedgerRow {
  item_id: string;
  task_id: string;
  trust_class: "D" | "F";
  kind: LedgerKind;
  text_content: string;
  evidence_pins_json: string;
  depends_on_json: string;
  status: LedgerStatus;
  taint_level: TaintLevel;
  taint_sources_json: string;
  merged_by: "user" | "main" | "runtime" | "stage_b";
  rev: number;
  revoked_by: string | null;
  revoke_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface HandoffRow {
  handoff_id: string;
  task_id: string;
  branch_id: string;
  raw_artifact_id: string;
  claims_json: string;
  stage_a_json: string | null;
  stage_b_json: string | null;
  verdict: HandoffVerdict;
  created_at: string;
  resolved_at: string | null;
}

export interface TodoRow {
  todo_id: string;
  task_id: string;
  position: number;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Repositories - thin, typed wrappers over prepared statements
// ---------------------------------------------------------------------------

export class TaskRepo {
  constructor(private readonly store: StateStore) {}

  create(input: {
    taskId: string;
    title?: string;
    workspaceRealpath: string;
    workspaceDev: number;
    workspaceIno: number;
    userGoal?: string;
    mode?: "plan" | "exec";
    securityBadge?: TaskRow["security_badge"];
    maxSpawns?: number;
  }): Promise<void> {
    const ts = this.store.timestamp();
    return this.store.write((db) => {
      db.prepare(
        `INSERT INTO tasks (task_id,title,workspace_realpath,workspace_dev,workspace_ino,user_goal,mode,status,security_badge,max_spawns,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        input.taskId,
        input.title ?? "",
        input.workspaceRealpath,
        input.workspaceDev,
        input.workspaceIno,
        input.userGoal ?? "",
        input.mode ?? "exec",
        "created",
        input.securityBadge ?? "Native Secure",
        input.maxSpawns ?? 4,
        ts,
        ts,
      );
    });
  }

  get(taskId: string): TaskRow | undefined {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | undefined,
    );
  }

  list(limit = 20): TaskRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?").all(limit) as unknown as TaskRow[],
    );
  }

  listByWorkspace(workspaceRealpath: string, limit = 20): TaskRow[] {
    return this.store.read(
      (db) =>
        db
          .prepare("SELECT * FROM tasks WHERE workspace_realpath = ? ORDER BY updated_at DESC LIMIT ?")
          .all(workspaceRealpath, limit) as unknown as TaskRow[],
    );
  }

  transition(taskId: string, next: TaskStatus, reason: string, actor: "runtime" | "user" | "policy"): Promise<void> {
    const allowed = TASK_TRANSITIONS;
    return this.store.write((db) => {
      const row = db.prepare("SELECT status FROM tasks WHERE task_id = ?").get(taskId) as { status: TaskStatus } | undefined;
      if (!row) throw new Error(`task ${taskId} not found`);
      if (row.status !== next && !allowed[row.status]?.includes(next)) {
        throw new Error(`illegal task transition ${row.status} -> ${next} (${actor}: ${reason})`);
      }
      db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?").run(next, this.store.timestamp(), taskId);
    });
  }

  setMode(taskId: string, mode: "plan" | "exec"): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET mode = ?, updated_at = ? WHERE task_id = ?").run(mode, this.store.timestamp(), taskId);
    });
  }

  setSecurityBadge(taskId: string, badge: TaskRow["security_badge"]): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET security_badge = ?, updated_at = ? WHERE task_id = ?").run(badge, this.store.timestamp(), taskId);
    });
  }

  setTitle(taskId: string, title: string): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE task_id = ?").run(title, this.store.timestamp(), taskId);
    });
  }

  /** Persist the latest run failure for session diagnostics and recovery UI. */
  setFailure(taskId: string, failure: { code: string; message: string; tool?: string }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        "UPDATE tasks SET failure_code = ?, failure_message = ?, failed_tool = ?, updated_at = ? WHERE task_id = ?",
      ).run(failure.code, failure.message.slice(0, 4000), failure.tool ?? null, this.store.timestamp(), taskId);
    });
  }

  /** Clear a previous failure when a task starts a successful resumed run. */
  clearFailure(taskId: string): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET failure_code = NULL, failure_message = NULL, failed_tool = NULL, updated_at = ? WHERE task_id = ?").run(
        this.store.timestamp(),
        taskId,
      );
    });
  }

  /** Update the task goal; like constraints, changing it bumps constraints_version (spec §9.5). */
  setGoal(taskId: string, goal: string): Promise<number> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET user_goal = ?, constraints_version = constraints_version + 1, updated_at = ? WHERE task_id = ?").run(
        goal,
        this.store.timestamp(),
        taskId,
      );
      const row = db.prepare("SELECT constraints_version FROM tasks WHERE task_id = ?").get(taskId) as { constraints_version: number };
      return row.constraints_version;
    });
  }

  /**
   * Replace the task's authorized network scope. Scope changes bump
   * constraints_version like goal changes, so running branches go stale.
   */
  setScope(taskId: string, scope: readonly string[]): Promise<number> {
    const normalized = [...new Set(scope.map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0))];
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET scope_json = ?, constraints_version = constraints_version + 1, updated_at = ? WHERE task_id = ?").run(
        JSON.stringify(normalized),
        this.store.timestamp(),
        taskId,
      );
      const row = db.prepare("SELECT constraints_version FROM tasks WHERE task_id = ?").get(taskId) as { constraints_version: number };
      return row.constraints_version;
    });
  }

  /** Authorized network scope of a task (empty when none was granted). */
  getScope(taskId: string): string[] {
    return this.store.read((db) => {
      const row = db.prepare("SELECT scope_json FROM tasks WHERE task_id = ?").get(taskId) as { scope_json: string } | undefined;
      if (!row) return [];
      try {
        const parsed = JSON.parse(row.scope_json) as unknown;
        return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
      } catch {
        return [];
      }
    });
  }

  bumpConstraints(taskId: string): Promise<number> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET constraints_version = constraints_version + 1, updated_at = ? WHERE task_id = ?").run(
        this.store.timestamp(),
        taskId,
      );
      const row = db.prepare("SELECT constraints_version FROM tasks WHERE task_id = ?").get(taskId) as { constraints_version: number };
      return row.constraints_version;
    });
  }

  bumpLedger(taskId: string): Promise<number> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET ledger_version = ledger_version + 1, updated_at = ? WHERE task_id = ?").run(
        this.store.timestamp(),
        taskId,
      );
      const row = db.prepare("SELECT ledger_version FROM tasks WHERE task_id = ?").get(taskId) as { ledger_version: number };
      return row.ledger_version;
    });
  }

  addCost(taskId: string, usd: number): Promise<number> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET total_cost_usd = total_cost_usd + ?, updated_at = ? WHERE task_id = ?").run(
        usd,
        this.store.timestamp(),
        taskId,
      );
      const row = db.prepare("SELECT total_cost_usd FROM tasks WHERE task_id = ?").get(taskId) as { total_cost_usd: number };
      return row.total_cost_usd;
    });
  }

  /**
   * Sum of per-message cost recorded since an ISO timestamp. Messages carry
   * the cost of the turn that produced them, so this is an accurate daily
   * figure (a lifetime task total would count old spending again whenever the
   * task was touched today).
   */
  costSince(sinceIso: string): number {
    return this.store.read((db) => {
      const row = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM session_messages WHERE created_at >= ?").get(sinceIso) as { s: number };
      return row.s;
    });
  }

  /** Sum of recorded task cost for one workspace realpath (project cap). */
  sumCostForWorkspace(workspaceRealpath: string, excludeTaskId?: string): number {
    return this.store.read((db) => {
      const row = (
        excludeTaskId
          ? db.prepare("SELECT COALESCE(SUM(total_cost_usd), 0) AS s FROM tasks WHERE workspace_realpath = ? AND task_id != ?").get(workspaceRealpath, excludeTaskId)
          : db.prepare("SELECT COALESCE(SUM(total_cost_usd), 0) AS s FROM tasks WHERE workspace_realpath = ?").get(workspaceRealpath)
      ) as { s: number };
      return row.s;
    });
  }

  tripBreaker(taskId: string): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE tasks SET breaker_tripped = 1, updated_at = ? WHERE task_id = ?").run(this.store.timestamp(), taskId);
    });
  }

  useSpawn(taskId: string): Promise<boolean> {
    return this.store.write((db) => {
      const row = db.prepare("SELECT spawns_used, max_spawns FROM tasks WHERE task_id = ?").get(taskId) as
        | { spawns_used: number; max_spawns: number }
        | undefined;
      if (!row) throw new Error(`task ${taskId} not found`);
      if (row.spawns_used >= row.max_spawns) return false;
      db.prepare("UPDATE tasks SET spawns_used = spawns_used + 1, updated_at = ? WHERE task_id = ?").run(
        this.store.timestamp(),
        taskId,
      );
      return true;
    });
  }
}

export const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  created: ["running", "failed", "cancelled"],
  running: ["awaiting_approval", "paused", "completed", "failed", "cancelled", "quarantined"],
  awaiting_approval: ["running", "paused", "cancelled", "failed"],
  paused: ["running", "cancelled", "failed"],
  completed: [],
  cancelled: [],
  failed: ["paused", "running"],
  quarantined: [],
};

export class MessageRepo {
  constructor(private readonly store: StateStore) {}

  append(input: {
    messageId: string;
    taskId: string;
    agentId: string;
    parentMessageId?: string | null;
    seq: number;
    role: MessageRole;
    trustClass: TrustClass;
    taintLevel?: TaintLevel;
    taintSources?: string[];
    contentText?: string | null;
    contentArtifactId?: string | null;
    providerId?: string | null;
    modelId?: string | null;
    egressClass?: "local" | "private_enterprise" | "public_cloud" | null;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cachedTokens?: number;
    retryTokens?: number;
    costUsd?: number;
    toolCallId?: string | null;
    toolName?: string | null;
    toolCalls?: readonly { id: string; name: string; args: Record<string, unknown> }[] | null;
    toolCallsJson?: string | null;
    reasoning?: string | null;
    contentParts?: readonly MessageContentPart[] | null;
    contentPartsJson?: string | null;
  }): Promise<void> {
    const toolCallsJson =
      input.toolCallsJson !== undefined
        ? input.toolCallsJson
        : input.toolCalls && input.toolCalls.length > 0
          ? JSON.stringify(input.toolCalls)
          : null;
    const contentPartsJson =
      input.contentPartsJson !== undefined
        ? input.contentPartsJson
        : input.contentParts && input.contentParts.length > 0
          ? JSON.stringify(input.contentParts)
          : null;
    return this.store.write((db) => {
      db.prepare(
        `INSERT INTO session_messages (message_id,task_id,agent_id,parent_message_id,seq,role,trust_class,taint_level,taint_sources_json,content_text,content_artifact_id,provider_id,model_id,egress_class,input_tokens,output_tokens,reasoning_tokens,cached_tokens,retry_tokens,cost_usd,tool_call_id,tool_name,tool_calls_json,reasoning,content_parts_json,is_active_branch,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
      ).run(
        input.messageId,
        input.taskId,
        input.agentId,
        input.parentMessageId ?? null,
        input.seq,
        input.role,
        input.trustClass,
        input.taintLevel ?? "none",
        JSON.stringify(input.taintSources ?? []),
        input.contentText ?? null,
        input.contentArtifactId ?? null,
        input.providerId ?? null,
        input.modelId ?? null,
        input.egressClass ?? null,
        input.inputTokens ?? 0,
        input.outputTokens ?? 0,
        input.reasoningTokens ?? 0,
        input.cachedTokens ?? 0,
        input.retryTokens ?? 0,
        input.costUsd ?? 0,
        input.toolCallId ?? null,
        input.toolName ?? null,
        toolCallsJson,
        input.reasoning ?? null,
        contentPartsJson,
        this.store.timestamp(),
      );
    });
  }

  listForAgent(taskId: string, agentId: string, activeOnly = true): MessageRow[] {
    return this.store.read(
      (db) =>
        db
          .prepare(
            `SELECT * FROM session_messages WHERE task_id = ? AND agent_id = ?${activeOnly ? " AND is_active_branch = 1" : ""} ORDER BY seq ASC`,
          )
          .all(taskId, agentId) as unknown as MessageRow[],
    );
  }

  listForTask(taskId: string, activeOnly = true): MessageRow[] {
    return this.store.read(
      (db) =>
        db
          .prepare(
            `SELECT * FROM session_messages WHERE task_id = ?${activeOnly ? " AND is_active_branch = 1" : ""} ORDER BY agent_id ASC, seq ASC`,
          )
          .all(taskId) as unknown as MessageRow[],
    );
  }

  nextSeq(taskId: string, agentId: string): number {
    return this.store.read((db) => {
      const row = db
        .prepare("SELECT COALESCE(MAX(seq), -1) AS m FROM session_messages WHERE task_id = ? AND agent_id = ?")
        .get(taskId, agentId) as { m: number };
      return row.m + 1;
    });
  }

  /** Undo: deactivate messages after `seq` (keeps rows for audit, flips active flag). */
  truncateAfter(taskId: string, agentId: string, seq: number): Promise<number> {
    return this.store.write((db) => {
      const res = db
        .prepare("UPDATE session_messages SET is_active_branch = 0 WHERE task_id = ? AND agent_id = ? AND seq > ? AND is_active_branch = 1")
        .run(taskId, agentId, seq);
      return Number(res.changes);
    });
  }

  usageSum(taskId: string): { input: number; output: number; reasoning: number; cached: number; retry: number; costUsd: number } {
    return this.store.read((db) => {
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
                  COALESCE(SUM(reasoning_tokens),0) AS reasoning, COALESCE(SUM(cached_tokens),0) AS cached,
                  COALESCE(SUM(retry_tokens),0) AS retry, COALESCE(SUM(cost_usd),0) AS cost
           FROM session_messages WHERE task_id = ?`,
        )
        .get(taskId) as { input: number; output: number; reasoning: number; cached: number; retry: number; cost: number };
      return { input: row.input, output: row.output, reasoning: row.reasoning, cached: row.cached, retry: row.retry, costUsd: row.cost };
    });
  }
}

export class ToolCallRepo {
  constructor(private readonly store: StateStore) {}

  /** Two-phase: begin() writes pending_exec BEFORE the side effect. */
  begin(input: {
    callId: string;
    taskId: string;
    agentId: string;
    callSeq: number;
    idempotencyKey: string;
    idempotencyClass: ToolCallRow["idempotency_class"];
    toolName: string;
    args: Record<string, unknown>;
  }): Promise<void> {
    return this.store.write((db) => {
      const row = db.prepare("SELECT status, result_artifact_id FROM tool_calls WHERE idempotency_key = ?").get(input.idempotencyKey) as
        | { status: ToolCallStatus; result_artifact_id: string | null }
        | undefined;
      if (row) {
        if (row.status === "completed") return; // replay: caller reuses cached result
        if (row.status === "pending_exec" || row.status === "unknown_outcome") {
          throw new Error(`idempotency conflict: ${input.idempotencyKey} is ${row.status}`);
        }
        // failed/denied: allow a new attempt with the same key by resetting the row
        db.prepare("UPDATE tool_calls SET status='pending_exec', started_at=?, finished_at=NULL, deny_reason=NULL WHERE idempotency_key=?").run(
          this.store.timestamp(),
          input.idempotencyKey,
        );
        return;
      }
      const nextRow = db
        .prepare("SELECT COALESCE(MAX(call_seq), 0) + 1 AS s FROM tool_calls WHERE task_id = ? AND agent_id = ?")
        .get(input.taskId, input.agentId) as { s: number };
      const atomicCallSeq = Math.max(input.callSeq, nextRow.s);
      db.prepare(
        `INSERT INTO tool_calls (call_id,task_id,agent_id,call_seq,idempotency_key,idempotency_class,tool_name,args_json,status,started_at)
         VALUES (?,?,?,?,?,?,?,?,'pending_exec',?)`,
      ).run(
        input.callId,
        input.taskId,
        input.agentId,
        atomicCallSeq,
        input.idempotencyKey,
        input.idempotencyClass,
        input.toolName,
        canonicalJson(input.args),
        this.store.timestamp(),
      );
    });
  }

  finish(callId: string, status: ToolCallStatus, extra?: { resultArtifactId?: string; denyReason?: string; taintLevel?: TaintLevel }): Promise<void> {
    return this.store.write((db) => {
      if (status === "pending_exec") throw new Error("finish() requires a terminal status");
      db.prepare(
        "UPDATE tool_calls SET status=?, result_artifact_id=?, deny_reason=?, taint_level=COALESCE(?, taint_level), finished_at=? WHERE call_id=?",
      ).run(status, extra?.resultArtifactId ?? null, extra?.denyReason ?? null, extra?.taintLevel ?? null, this.store.timestamp(), callId);
    });
  }

  get(callId: string): ToolCallRow | undefined {
    return this.store.read((db) => db.prepare("SELECT * FROM tool_calls WHERE call_id = ?").get(callId) as ToolCallRow | undefined);
  }

  getByKey(key: string): ToolCallRow | undefined {
    return this.store.read((db) => db.prepare("SELECT * FROM tool_calls WHERE idempotency_key = ?").get(key) as ToolCallRow | undefined);
  }

  listForTask(taskId: string): ToolCallRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM tool_calls WHERE task_id = ? ORDER BY call_seq ASC").all(taskId) as unknown as ToolCallRow[],
    );
  }

  pendingForTask(taskId: string): ToolCallRow[] {
    return this.store.read(
      (db) =>
        db
          .prepare("SELECT * FROM tool_calls WHERE task_id = ? AND status IN ('pending_exec','unknown_outcome') ORDER BY call_seq")
          .all(taskId) as unknown as ToolCallRow[],
    );
  }

  markUnknown(taskId: string): Promise<number> {
    return this.store.write((db) => {
      const res = db.prepare("UPDATE tool_calls SET status='unknown_outcome' WHERE task_id = ? AND status='pending_exec'").run(taskId);
      return Number(res.changes);
    });
  }

  nextSeq(taskId: string, agentId: string): number {
    return this.store.read((db) => {
      const row = db.prepare("SELECT COALESCE(MAX(call_seq),-1) AS m FROM tool_calls WHERE task_id=? AND agent_id=?").get(taskId, agentId) as { m: number };
      return row.m + 1;
    });
  }
}

export class AuditRepo {
  constructor(private readonly store: StateStore) {}

  append(row: AuditRow): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        "INSERT INTO audit (task_id,agent_id,event_type,policy_sha256,payload_json,prev_hash,row_hash,created_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run(row.task_id, row.agent_id, row.event_type, row.policy_sha256, row.payload_json, row.prev_hash, row.row_hash, row.created_at);
    });
  }

  /**
   * Atomically append a row whose hash commits to the current chain head.
   *
   * Reading the head and inserting must happen inside one write transaction:
   * otherwise concurrent appends all observe the same prev_hash and the chain
   * is permanently broken (each row is individually unique, so the insert
   * itself succeeds).
   */
  appendChained(
    input: Omit<AuditRow, "prev_hash" | "row_hash">,
    computeRowHash: (prevHash: string) => string,
  ): Promise<AuditRow> {
    return this.store.write((db) => {
      const last = db.prepare("SELECT row_hash FROM audit WHERE task_id = ? ORDER BY audit_seq DESC LIMIT 1").get(input.task_id) as
        | { row_hash: string }
        | undefined;
      const prevHash = last?.row_hash ?? "0".repeat(64);
      const rowHash = computeRowHash(prevHash);
      db.prepare(
        "INSERT INTO audit (task_id,agent_id,event_type,policy_sha256,payload_json,prev_hash,row_hash,created_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run(input.task_id, input.agent_id, input.event_type, input.policy_sha256, input.payload_json, prevHash, rowHash, input.created_at);
      return { ...input, prev_hash: prevHash, row_hash: rowHash };
    });
  }

  lastHash(taskId: string): string | undefined {
    return this.store.read((db) => {
      const row = db.prepare("SELECT row_hash FROM audit WHERE task_id = ? ORDER BY audit_seq DESC LIMIT 1").get(taskId) as
        | { row_hash: string }
        | undefined;
      return row?.row_hash;
    });
  }

  list(taskId: string): AuditRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM audit WHERE task_id = ? ORDER BY audit_seq ASC").all(taskId) as unknown as AuditRow[],
    );
  }

  count(): number {
    return this.store.read((db) => (db.prepare("SELECT COUNT(*) AS c FROM audit").get() as { c: number }).c);
  }
}

export class GrantRepo {
  constructor(private readonly store: StateStore) {}

  add(input: { grantId: string; taskId: string; agentId?: string; scopePattern: string; actionKind: string; decision: GrantRow["decision"]; reason?: string; expiresAt?: string }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        "INSERT INTO grants (grant_id,task_id,agent_id,scope_pattern,action_kind,decision,reason,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      ).run(input.grantId, input.taskId, input.agentId ?? "main", input.scopePattern, input.actionKind, input.decision, input.reason ?? null, input.expiresAt ?? null, this.store.timestamp());
    });
  }

  findActive(taskId: string, scopePattern: string, actionKind: string, agentId = "main"): GrantRow | undefined {
    return this.store.read((db) => {
      const row = db
        .prepare(
          `SELECT * FROM grants WHERE task_id=? AND agent_id=? AND scope_pattern=? AND action_kind=? AND revoked_at IS NULL
           AND decision IN ('allow_once','allow_ttl') AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(taskId, agentId, scopePattern, actionKind, this.store.timestamp()) as GrantRow | undefined;
      return row;
    });
  }

  revoke(grantId: string): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE grants SET revoked_at=? WHERE grant_id=?").run(this.store.timestamp(), grantId);
    });
  }

  list(taskId: string, includeRevoked = false): GrantRow[] {
    return this.store.read(
      (db) =>
        db
          .prepare(`SELECT * FROM grants WHERE task_id = ?${includeRevoked ? "" : " AND revoked_at IS NULL"} ORDER BY created_at DESC`)
          .all(taskId) as unknown as GrantRow[],
    );
  }

  revokeAll(taskId: string): Promise<number> {
    return this.store.write((db) => {
      const res = db.prepare("UPDATE grants SET revoked_at=? WHERE task_id=? AND revoked_at IS NULL").run(this.store.timestamp(), taskId);
      return Number(res.changes);
    });
  }

  /** Atomically consume a one-shot grant; false when another call already used it. */
  consumeOnce(grantId: string): Promise<boolean> {
    return this.store.write((db) => {
      const res = db
        .prepare("UPDATE grants SET revoked_at=? WHERE grant_id=? AND decision='allow_once' AND revoked_at IS NULL")
        .run(this.store.timestamp(), grantId);
      return Number(res.changes) === 1;
    });
  }
}

export class CheckpointRepo {
  constructor(private readonly store: StateStore) {}

  add(input: { checkpointId: string; taskId: string; callId?: string; gitRef?: string; filesManifest: string[] }): Promise<void> {
    return this.store.write((db) => {
      db.prepare("INSERT INTO checkpoints (checkpoint_id,task_id,call_id,git_ref,files_manifest_json,created_at) VALUES (?,?,?,?,?,?)").run(
        input.checkpointId,
        input.taskId,
        input.callId ?? null,
        input.gitRef ?? null,
        JSON.stringify(input.filesManifest),
        this.store.timestamp(),
      );
    });
  }

  get(checkpointId: string): CheckpointRow | undefined {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM checkpoints WHERE checkpoint_id = ?").get(checkpointId) as CheckpointRow | undefined,
    );
  }

  latest(taskId: string): CheckpointRow | undefined {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId) as CheckpointRow | undefined,
    );
  }

  list(taskId: string): CheckpointRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC").all(taskId) as unknown as CheckpointRow[],
    );
  }
}

export class SlotRepo {
  constructor(private readonly store: StateStore) {}

  allocate(input: { slotId: string; taskId: string; spawnSeq: number; branchId: string; branchKind: SlotRow["branch_kind"]; basisConstraintsV: number; basisSnapshotId?: string; capsuleArtifactId?: string }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        `INSERT INTO slots (slot_id,task_id,spawn_seq,branch_id,branch_kind,status,basis_constraints_v,basis_snapshot_id,capsule_artifact_id,created_at)
         VALUES (?,?,?,?,?,'allocated',?,?,?,?)`,
      ).run(input.slotId, input.taskId, input.spawnSeq, input.branchId, input.branchKind, input.basisConstraintsV, input.basisSnapshotId ?? null, input.capsuleArtifactId ?? null, this.store.timestamp());
    });
  }

  setStatus(branchId: string, status: SlotRow["status"]): Promise<void> {
    return this.store.write((db) => {
      const released = ["completed", "cancelled", "failed", "timed_out"].includes(status) ? this.store.timestamp() : null;
      db.prepare("UPDATE slots SET status=?, released_at=COALESCE(?, released_at) WHERE branch_id=?").run(status, released, branchId);
    });
  }

  liveCount(taskId: string): number {
    return this.store.read((db) => {
      const row = db.prepare("SELECT COUNT(*) AS c FROM slots WHERE task_id=? AND status IN ('allocated','running')").get(taskId) as { c: number };
      return row.c;
    });
  }

  list(taskId: string): SlotRow[] {
    return this.store.read((db) => db.prepare("SELECT * FROM slots WHERE task_id = ? ORDER BY spawn_seq").all(taskId) as unknown as SlotRow[]);
  }

  maxSpawnSeq(taskId: string): number {
    return this.store.read((db) => {
      const row = db.prepare("SELECT COALESCE(MAX(spawn_seq),0) AS m FROM slots WHERE task_id=?").get(taskId) as { m: number };
      return row.m;
    });
  }
}

export class LedgerRepo {
  constructor(private readonly store: StateStore) {}

  insert(input: {
    itemId: string;
    taskId: string;
    trustClass: "D" | "F";
    kind: LedgerKind;
    textContent: string;
    evidencePins?: unknown[];
    dependsOn?: string[];
    taintLevel?: TaintLevel;
    taintSources?: string[];
    mergedBy: "user" | "main" | "runtime" | "stage_b";
  }): Promise<void> {
    const ts = this.store.timestamp();
    return this.store.write((db) => {
      db.prepare(
        `INSERT INTO ledger_items (item_id,task_id,trust_class,kind,text_content,evidence_pins_json,depends_on_json,status,taint_level,taint_sources_json,merged_by,rev,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,'active',?,?,?,1,?,?)`,
      ).run(
        input.itemId,
        input.taskId,
        input.trustClass,
        input.kind,
        input.textContent,
        JSON.stringify(input.evidencePins ?? []),
        JSON.stringify(input.dependsOn ?? []),
        input.taintLevel ?? "none",
        JSON.stringify(input.taintSources ?? []),
        input.mergedBy,
        ts,
        ts,
      );
    });
  }

  get(itemId: string): LedgerItem | undefined {
    const row = this.store.read((db) => db.prepare("SELECT * FROM ledger_items WHERE item_id = ?").get(itemId) as LedgerRow | undefined);
    return row ? rowToLedgerItem(row) : undefined;
  }

  listActive(taskId: string): LedgerItem[] {
    const rows = this.store.read(
      (db) => db.prepare("SELECT * FROM ledger_items WHERE task_id=? AND status IN ('active','needs_reverify') ORDER BY created_at").all(taskId) as unknown as LedgerRow[],
    );
    return rows.map(rowToLedgerItem);
  }

  listAll(taskId: string): LedgerItem[] {
    const rows = this.store.read(
      (db) => db.prepare("SELECT * FROM ledger_items WHERE task_id=? ORDER BY created_at").all(taskId) as unknown as LedgerRow[],
    );
    return rows.map(rowToLedgerItem);
  }

  setStatus(itemId: string, status: LedgerStatus, opts?: { revokedBy?: string; revokeReason?: string }): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE ledger_items SET status=?, revoked_by=COALESCE(?, revoked_by), revoke_reason=COALESCE(?, revoke_reason), rev=rev+1, updated_at=? WHERE item_id=?").run(
        status,
        opts?.revokedBy ?? null,
        opts?.revokeReason ?? null,
        this.store.timestamp(),
        itemId,
      );
    });
  }

  /** Transitive dependents of a set of items (used by /revert propagation). */
  dependentsOf(taskId: string, itemIds: string[]): LedgerItem[] {
    const all = this.listAll(taskId);
    const byDep = new Map<string, LedgerItem[]>();
    for (const item of all) {
      for (const dep of item.dependsOn) {
        const list = byDep.get(dep) ?? [];
        list.push(item);
        byDep.set(dep, list);
      }
    }
    const seen = new Set<string>(itemIds);
    const queue = [...itemIds];
    const out: LedgerItem[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const dependent of byDep.get(id) ?? []) {
        if (seen.has(dependent.itemId)) continue;
        seen.add(dependent.itemId);
        out.push(dependent);
        queue.push(dependent.itemId);
      }
    }
    return out;
  }
}

function rowToLedgerItem(row: LedgerRow): LedgerItem {
  return {
    itemId: row.item_id,
    taskId: row.task_id,
    trustClass: row.trust_class,
    kind: row.kind,
    textContent: row.text_content,
    evidencePins: JSON.parse(row.evidence_pins_json),
    dependsOn: JSON.parse(row.depends_on_json),
    status: row.status,
    taintLevel: row.taint_level,
    taintSources: JSON.parse(row.taint_sources_json),
    mergedBy: row.merged_by,
    rev: row.rev,
    revokedBy: row.revoked_by ?? undefined,
    revokeReason: row.revoke_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class HandoffRepo {
  constructor(private readonly store: StateStore) {}

  insert(input: { handoffId: string; taskId: string; branchId: string; rawArtifactId: string; claims: HandoffClaim[] }): Promise<void> {
    return this.store.write((db) => {
      db.prepare("INSERT INTO handoffs (handoff_id,task_id,branch_id,raw_artifact_id,claims_json,verdict,created_at) VALUES (?,?,?,?,?,'pending',?)").run(
        input.handoffId,
        input.taskId,
        input.branchId,
        input.rawArtifactId,
        JSON.stringify(input.claims),
        this.store.timestamp(),
      );
    });
  }

  setStageA(handoffId: string, stageA: unknown): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE handoffs SET stage_a_json=? WHERE handoff_id=?").run(JSON.stringify(stageA), handoffId);
    });
  }

  finalize(handoffId: string, verdict: HandoffVerdict, stageB?: unknown): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE handoffs SET verdict=?, stage_b_json=COALESCE(?, stage_b_json), resolved_at=? WHERE handoff_id=?").run(
        verdict,
        stageB === undefined ? null : JSON.stringify(stageB),
        this.store.timestamp(),
        handoffId,
      );
    });
  }

  get(handoffId: string): HandoffRow | undefined {
    return this.store.read((db) => db.prepare("SELECT * FROM handoffs WHERE handoff_id = ?").get(handoffId) as HandoffRow | undefined);
  }

  list(taskId: string): HandoffRow[] {
    return this.store.read((db) => db.prepare("SELECT * FROM handoffs WHERE task_id=? ORDER BY created_at").all(taskId) as unknown as HandoffRow[]);
  }

  listByBranch(taskId: string, branchId: string): HandoffRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM handoffs WHERE task_id=? AND branch_id=? ORDER BY created_at").all(taskId, branchId) as unknown as HandoffRow[],
    );
  }
}

export class TodoRepo {
  constructor(private readonly store: StateStore) {}

  replaceAll(taskId: string, todos: { content: string; status: TodoRow["status"] }[]): Promise<void> {
    return this.store.write((db) => {
      db.prepare("DELETE FROM todos WHERE task_id = ?").run(taskId);
      const stmt: StatementSync = db.prepare("INSERT INTO todos (todo_id,task_id,position,content,status,updated_at) VALUES (?,?,?,?,?,?)");
      todos.forEach((todo, index) => {
        stmt.run(`todo_${taskId}_${index}`, taskId, index, todo.content, todo.status, this.store.timestamp());
      });
    });
  }

  list(taskId: string): TodoRow[] {
    return this.store.read((db) => db.prepare("SELECT * FROM todos WHERE task_id=? ORDER BY position").all(taskId) as unknown as TodoRow[]);
  }
}

export class ProvenanceRepo {
  constructor(private readonly store: StateStore) {}

  add(input: {
    taskId: string;
    srcType: "artifact" | "message" | "tool_call" | "ledger_item";
    srcId: string;
    dstType: "artifact" | "message" | "tool_call" | "ledger_item";
    dstId: string;
    relation: "read_into" | "derived_from" | "summarized_into" | "verified_by";
    propagatedTaint: TaintLevel;
  }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        `INSERT OR IGNORE INTO provenance_edges (task_id,src_type,src_id,dst_type,dst_id,relation,propagated_taint,created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(input.taskId, input.srcType, input.srcId, input.dstType, input.dstId, input.relation, input.propagatedTaint, this.store.timestamp());
    });
  }

  sourcesOf(taskId: string, dstType: string, dstId: string): { srcType: string; srcId: string; taint: TaintLevel }[] {
    return this.store.read((db) => {
      const rows = db
        .prepare("SELECT src_type, src_id, propagated_taint FROM provenance_edges WHERE task_id=? AND dst_type=? AND dst_id=?")
        .all(taskId, dstType, dstId) as { src_type: string; src_id: string; propagated_taint: TaintLevel }[];
      return rows.map((r) => ({ srcType: r.src_type, srcId: r.src_id, taint: r.propagated_taint }));
    });
  }
}

export interface ArtifactRow {
  artifact_id: string;
  task_id: string;
  kind: string;
  sha256: string;
  byte_size: number;
  trust_class: TrustClass;
  taint_level: TaintLevel;
  taint_sources_json: string;
  redacted_lines_json: string;
  origin: string;
  tags_json: string;
  created_at: string;
}

export class ArtifactRepo {
  constructor(private readonly store: StateStore) {}

  insert(input: {
    artifactId: string;
    taskId: string;
    kind: string;
    sha256: string;
    byteSize: number;
    trustClass: TrustClass;
    taintLevel?: TaintLevel;
    taintSources?: string[];
    redactedLines?: number[];
    origin: string;
    tags?: string[];
  }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        `INSERT INTO artifacts (artifact_id,task_id,kind,sha256,byte_size,trust_class,taint_level,taint_sources_json,redacted_lines_json,origin,tags_json,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        input.artifactId,
        input.taskId,
        input.kind,
        input.sha256,
        input.byteSize,
        input.trustClass,
        input.taintLevel ?? "none",
        JSON.stringify(input.taintSources ?? []),
        JSON.stringify(input.redactedLines ?? []),
        input.origin,
        JSON.stringify(input.tags ?? []),
        this.store.timestamp(),
      );
    });
  }

  get(artifactId: string): ArtifactRow | undefined {
    return this.store.read((db) => db.prepare("SELECT * FROM artifacts WHERE artifact_id = ?").get(artifactId) as ArtifactRow | undefined);
  }

  listByTask(taskId: string, kind?: string): ArtifactRow[] {
    return this.store.read(
      (db) =>
        (kind
          ? db.prepare("SELECT * FROM artifacts WHERE task_id=? AND kind=? ORDER BY created_at").all(taskId, kind)
          : db.prepare("SELECT * FROM artifacts WHERE task_id=? ORDER BY created_at").all(taskId)) as unknown as ArtifactRow[],
    );
  }
}


export class ImageAttachmentRepo {
  constructor(private readonly store: StateStore) {}

  insert(input: ImageAttachment & { taskId: string; messageId?: string | null }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        `INSERT OR REPLACE INTO image_attachments
           (attachment_id,task_id,message_id,artifact_id,mime_type,size_bytes,width,height,sha256,source_path,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        input.id,
        input.taskId,
        input.messageId ?? null,
        input.artifactId,
        input.mimeType,
        input.sizeBytes,
        input.width ?? null,
        input.height ?? null,
        input.sha256,
        input.sourcePath ?? null,
        input.createdAt,
      );
    });
  }

  get(attachmentId: string): ImageAttachmentRow | undefined {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM image_attachments WHERE attachment_id = ?").get(attachmentId) as ImageAttachmentRow | undefined,
    );
  }

  listByTask(taskId: string): ImageAttachmentRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM image_attachments WHERE task_id = ? ORDER BY created_at ASC").all(taskId) as unknown as ImageAttachmentRow[],
    );
  }

  listByMessage(messageId: string): ImageAttachmentRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM image_attachments WHERE message_id = ? ORDER BY created_at ASC").all(messageId) as unknown as ImageAttachmentRow[],
    );
  }

  /** Reference count across image_attachments rows and session_messages content_parts_json / compaction summaries. */
  countArtifactReferences(artifactId: string): number {
    return this.store.read((db) => {
      const att = db.prepare("SELECT COUNT(*) AS c FROM image_attachments WHERE artifact_id = ?").get(artifactId) as { c: number };
      const msg = db
        .prepare("SELECT COUNT(*) AS c FROM session_messages WHERE content_parts_json LIKE ? OR content_text LIKE ?")
        .get(`%${artifactId}%`, `%${artifactId}%`) as { c: number };
      return att.c + msg.c;
    });
  }

  isArtifactReferenced(artifactId: string): boolean {
    return this.countArtifactReferences(artifactId) > 0;
  }

  toAttachment(row: ImageAttachmentRow): ImageAttachment {
    return {
      id: row.attachment_id,
      artifactId: row.artifact_id,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      ...(row.width !== null ? { width: row.width } : {}),
      ...(row.height !== null ? { height: row.height } : {}),
      sha256: row.sha256,
      ...(row.source_path !== null ? { sourcePath: row.source_path } : {}),
      createdAt: row.created_at,
    };
  }
}

export interface Repositories {
  tasks: TaskRepo;
  messages: MessageRepo;
  toolCalls: ToolCallRepo;
  audit: AuditRepo;
  grants: GrantRepo;
  checkpoints: CheckpointRepo;
  slots: SlotRepo;
  ledger: LedgerRepo;
  handoffs: HandoffRepo;
  todos: TodoRepo;
  provenance: ProvenanceRepo;
  artifacts: ArtifactRepo;
  images: ImageAttachmentRepo;
  sessionTree: SessionTreeRepo;
}

export function createRepositories(store: StateStore): Repositories {
  return {
    tasks: new TaskRepo(store),
    messages: new MessageRepo(store),
    toolCalls: new ToolCallRepo(store),
    audit: new AuditRepo(store),
    grants: new GrantRepo(store),
    checkpoints: new CheckpointRepo(store),
    slots: new SlotRepo(store),
    ledger: new LedgerRepo(store),
    handoffs: new HandoffRepo(store),
    todos: new TodoRepo(store),
    provenance: new ProvenanceRepo(store),
    artifacts: new ArtifactRepo(store),
    images: new ImageAttachmentRepo(store),
    sessionTree: new SessionTreeRepo(store),
  };
}

export type { Impact };

// ---------------------------------------------------------------------------
// Session Tree: branch relationships between sessions (sessions = tasks)
// ---------------------------------------------------------------------------

export type SessionBranchStatus = "active" | "archived";

export interface SessionTreeRow {
  session_id: string;
  parent_session_id: string | null;
  fork_from_seq: number | null;
  branch_name: string | null;
  status: SessionBranchStatus;
  created_at: number;
  archived_at: number | null;
}

export class SessionTreeRepo {
  constructor(private readonly store: StateStore) {}

  get(sessionId: string): SessionTreeRow | undefined {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM session_tree WHERE session_id = ?").get(sessionId) as SessionTreeRow | undefined,
    );
  }

  /** Insert a node; an existing node is left untouched (idempotent). */
  insertIfMissing(input: {
    sessionId: string;
    parentSessionId?: string | null;
    forkFromSeq?: number | null;
    branchName?: string | null;
    status?: SessionBranchStatus;
    createdAt: number;
  }): Promise<void> {
    return this.store.write((db) => {
      db.prepare(
        "INSERT OR IGNORE INTO session_tree (session_id,parent_session_id,fork_from_seq,branch_name,status,created_at,archived_at) VALUES (?,?,?,?,?,?,NULL)",
      ).run(
        input.sessionId,
        input.parentSessionId ?? null,
        input.forkFromSeq ?? null,
        input.branchName ?? null,
        input.status ?? "active",
        input.createdAt,
      );
    });
  }

  setStatus(sessionId: string, status: SessionBranchStatus, archivedAt: number | null): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE session_tree SET status = ?, archived_at = ? WHERE session_id = ?").run(status, archivedAt, sessionId);
    });
  }

  setBranchName(sessionId: string, name: string | null): Promise<void> {
    return this.store.write((db) => {
      db.prepare("UPDATE session_tree SET branch_name = ? WHERE session_id = ?").run(name, sessionId);
    });
  }

  children(sessionId: string): SessionTreeRow[] {
    return this.store.read(
      (db) =>
        db
          .prepare("SELECT * FROM session_tree WHERE parent_session_id = ? ORDER BY created_at ASC, session_id ASC")
          .all(sessionId) as unknown as SessionTreeRow[],
    );
  }

  listAll(): SessionTreeRow[] {
    return this.store.read(
      (db) => db.prepare("SELECT * FROM session_tree ORDER BY created_at ASC, session_id ASC").all() as unknown as SessionTreeRow[],
    );
  }
}
