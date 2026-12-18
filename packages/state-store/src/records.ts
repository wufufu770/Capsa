import { randomUUID } from "node:crypto";
import type { EvidencePin } from "@capsa/shared-types";
import { StateStoreError } from "./errors.js";
import { insertProvenanceEdge } from "./provenance.js";
import type { SqliteHandle } from "./sqlite.js";

export interface TaskRow {
  task_id: string;
  title: string;
  workspace_realpath: string;
  workspace_dev: number;
  workspace_ino: number;
  user_goal: string;
  mode: "plan" | "exec";
  status: string;
  security_badge: string;
  constraints_version?: number;
  total_cost_usd: number;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  message_id: string;
  task_id: string;
  agent_id: string;
  seq: number;
  role: string;
  trust_class: string;
  taint_level: string;
  taint_sources_json: string;
  content_text: string | null;
  content_artifact_id: string | null;
  provider_id: string | null;
  model_id: string | null;
  egress_class: string | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  retry_tokens: number;
  cost_usd: number;
  is_active_branch?: number;
  parent_message_id?: string | null;
  created_at: string;
}

export interface ToolCallRow {
  call_id: string;
  task_id: string;
  agent_id: string;
  call_seq: number;
  idempotency_key: string;
  idempotency_class: string;
  tool_name: string;
  args_json: string;
  status: string;
  deny_reason: string | null;
  result_artifact_id: string | null;
  taint_level: string;
  started_at: string;
  finished_at: string | null;
}

export interface AuditRow {
  audit_seq: number;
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
  scope_pattern: string;
  action_kind: string;
  decision: string;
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

export function insertTask(
  db: SqliteHandle,
  row: {
    taskId: string;
    title: string;
    workspaceRealpath: string;
    workspaceDev: number;
    workspaceIno: number;
    userGoal: string;
    mode: "plan" | "exec";
    securityBadge: string;
    now: string;
  },
): void {
  db.prepare(
    `INSERT INTO tasks (
      task_id, title, workspace_realpath, workspace_dev, workspace_ino, user_goal,
      mode, status, security_badge, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?)`,
  ).run(
    row.taskId,
    row.title,
    row.workspaceRealpath,
    row.workspaceDev,
    row.workspaceIno,
    row.userGoal,
    row.mode,
    row.securityBadge,
    row.now,
    row.now,
  );
}

export function getTask(db: SqliteHandle, taskId: string): TaskRow | undefined {
  return db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | undefined;
}

export function listTasks(db: SqliteHandle): TaskRow[] {
  return db.prepare("SELECT * FROM tasks ORDER BY updated_at DESC, task_id ASC").all() as TaskRow[];
}

export function updateTaskStatus(
  db: SqliteHandle,
  taskId: string,
  status: string,
  now: string,
): void {
  db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?").run(
    status,
    now,
    taskId,
  );
}

export function addTaskCost(db: SqliteHandle, taskId: string, costUsd: number, now: string): void {
  db.prepare(
    "UPDATE tasks SET total_cost_usd = total_cost_usd + ?, updated_at = ? WHERE task_id = ?",
  ).run(costUsd, now, taskId);
}

export function sumCostSince(db: SqliteHandle, sinceIso: string | null): number {
  const row = (
    sinceIso === null
      ? db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM session_messages").get()
      : db
          .prepare(
            "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM session_messages WHERE created_at >= ?",
          )
          .get(sinceIso)
  ) as { total: number };
  return row.total;
}

export function countRunningSlots(db: SqliteHandle): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM slots WHERE status IN ('allocated', 'running')")
    .get() as { n: number };
  return row.n;
}

export function nextMessageSeq(db: SqliteHandle, taskId: string, agentId: string): number {
  const row = db
    .prepare(
      "SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM session_messages WHERE task_id = ? AND agent_id = ?",
    )
    .get(taskId, agentId) as { seq: number };
  return row.seq;
}

export function insertMessage(
  db: SqliteHandle,
  row: {
    messageId?: string;
    taskId: string;
    agentId: string;
    seq: number;
    role: string;
    trustClass: string;
    taintLevel: string;
    taintSources: readonly string[];
    contentText: string | null;
    contentArtifactId?: string | null;
    providerId?: string | null;
    modelId?: string | null;
    egressClass?: string | null;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cachedTokens?: number;
    retryTokens?: number;
    costUsd?: number;
    now: string;
  },
): string {
  const messageId = row.messageId ?? randomUUID();
  db.prepare(
    `INSERT INTO session_messages (
      message_id, task_id, agent_id, seq, role, trust_class, taint_level, taint_sources_json,
      content_text, content_artifact_id, provider_id, model_id, egress_class,
      input_tokens, output_tokens, reasoning_tokens, cached_tokens, retry_tokens, cost_usd, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    messageId,
    row.taskId,
    row.agentId,
    row.seq,
    row.role,
    row.trustClass,
    row.taintLevel,
    JSON.stringify(row.taintSources),
    row.contentText,
    row.contentArtifactId ?? null,
    row.providerId ?? null,
    row.modelId ?? null,
    row.egressClass ?? null,
    row.inputTokens ?? 0,
    row.outputTokens ?? 0,
    row.reasoningTokens ?? 0,
    row.cachedTokens ?? 0,
    row.retryTokens ?? 0,
    row.costUsd ?? 0,
    row.now,
  );
  return messageId;
}

export function listMessages(db: SqliteHandle, taskId: string, agentId: string): MessageRow[] {
  return db
    .prepare("SELECT * FROM session_messages WHERE task_id = ? AND agent_id = ? ORDER BY seq ASC")
    .all(taskId, agentId) as MessageRow[];
}

export function insertArtifact(
  db: SqliteHandle,
  row: {
    artifactId?: string;
    taskId: string;
    kind: string;
    sha256: string;
    byteSize: number;
    trustClass: string;
    taintLevel: string;
    taintSources: readonly string[];
    redactedLines?: readonly number[];
    origin: string;
    now: string;
  },
): string {
  const artifactId = row.artifactId ?? randomUUID();
  db.prepare(
    `INSERT INTO artifacts (
      artifact_id, task_id, kind, sha256, byte_size, trust_class, taint_level,
      taint_sources_json, redacted_lines_json, origin, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    artifactId,
    row.taskId,
    row.kind,
    row.sha256,
    row.byteSize,
    row.trustClass,
    row.taintLevel,
    JSON.stringify(row.taintSources),
    JSON.stringify(row.redactedLines ?? []),
    row.origin,
    row.now,
  );
  return artifactId;
}

export function nextCallSeq(db: SqliteHandle, taskId: string, agentId: string): number {
  const row = db
    .prepare(
      "SELECT COALESCE(MAX(call_seq), -1) + 1 AS seq FROM tool_calls WHERE task_id = ? AND agent_id = ?",
    )
    .get(taskId, agentId) as { seq: number };
  return row.seq;
}

export function insertToolCall(
  db: SqliteHandle,
  row: {
    callId?: string;
    taskId: string;
    agentId: string;
    callSeq: number;
    idempotencyKey: string;
    idempotencyClass: string;
    toolName: string;
    argsJson: string;
    status: string;
    denyReason?: string | null;
    taintLevel: string;
    now: string;
  },
): string {
  const callId = row.callId ?? randomUUID();
  db.prepare(
    `INSERT INTO tool_calls (
      call_id, task_id, agent_id, call_seq, idempotency_key, idempotency_class, tool_name,
      args_json, status, deny_reason, taint_level, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    callId,
    row.taskId,
    row.agentId,
    row.callSeq,
    row.idempotencyKey,
    row.idempotencyClass,
    row.toolName,
    row.argsJson,
    row.status,
    row.denyReason ?? null,
    row.taintLevel,
    row.now,
    row.status === "pending_exec" ? null : row.now,
  );
  return callId;
}

export function finishToolCall(
  db: SqliteHandle,
  row: {
    callId: string;
    status: string;
    denyReason?: string | null;
    resultArtifactId?: string | null;
    taintLevel?: string;
    now: string;
  },
): void {
  db.prepare(
    `UPDATE tool_calls
     SET status = ?, deny_reason = COALESCE(?, deny_reason), result_artifact_id = COALESCE(?, result_artifact_id),
         taint_level = COALESCE(?, taint_level), finished_at = ?
     WHERE call_id = ?`,
  ).run(
    row.status,
    row.denyReason ?? null,
    row.resultArtifactId ?? null,
    row.taintLevel ?? null,
    row.now,
    row.callId,
  );
}

export function listToolCallsByStatus(
  db: SqliteHandle,
  taskId: string,
  status: string,
): ToolCallRow[] {
  return db
    .prepare("SELECT * FROM tool_calls WHERE task_id = ? AND status = ? ORDER BY call_seq ASC")
    .all(taskId, status) as ToolCallRow[];
}

export function getToolCall(db: SqliteHandle, callId: string): ToolCallRow | undefined {
  return db.prepare("SELECT * FROM tool_calls WHERE call_id = ?").get(callId) as
    | ToolCallRow
    | undefined;
}

export function latestAudit(db: SqliteHandle): AuditRow | undefined {
  return db.prepare("SELECT * FROM audit ORDER BY audit_seq DESC LIMIT 1").get() as
    | AuditRow
    | undefined;
}

export function insertAudit(
  db: SqliteHandle,
  row: {
    taskId: string;
    agentId: string;
    eventType: string;
    policySha256: string;
    payloadJson: string;
    prevHash: string;
    rowHash: string;
    now: string;
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO audit (
        task_id, agent_id, event_type, policy_sha256, payload_json, prev_hash, row_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.taskId,
      row.agentId,
      row.eventType,
      row.policySha256,
      row.payloadJson,
      row.prevHash,
      row.rowHash,
      row.now,
    );
  return Number(info.lastInsertRowid);
}

export function listAudit(db: SqliteHandle): AuditRow[] {
  return db.prepare("SELECT * FROM audit ORDER BY audit_seq ASC").all() as AuditRow[];
}

export function insertGrant(
  db: SqliteHandle,
  row: {
    grantId?: string;
    taskId: string;
    scopePattern: string;
    actionKind: string;
    decision: string;
    reason?: string | null;
    expiresAt?: string | null;
    now: string;
  },
): string {
  const grantId = row.grantId ?? randomUUID();
  db.prepare(
    `INSERT INTO grants (
      grant_id, task_id, scope_pattern, action_kind, decision, reason, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    grantId,
    row.taskId,
    row.scopePattern,
    row.actionKind,
    row.decision,
    row.reason ?? null,
    row.expiresAt ?? null,
    row.now,
  );
  return grantId;
}

export function listGrants(db: SqliteHandle, taskId: string): GrantRow[] {
  return db
    .prepare("SELECT * FROM grants WHERE task_id = ? ORDER BY created_at ASC, grant_id ASC")
    .all(taskId) as GrantRow[];
}

export function revokeGrant(db: SqliteHandle, grantId: string, now: string): void {
  db.prepare("UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL").run(
    now,
    grantId,
  );
}

export function revokeSessionGrants(db: SqliteHandle, taskId: string, now: string): void {
  db.prepare(
    `UPDATE grants SET revoked_at = ?
     WHERE task_id = ? AND decision = 'allow_ttl' AND revoked_at IS NULL`,
  ).run(now, taskId);
}

export function insertCheckpoint(
  db: SqliteHandle,
  row: {
    checkpointId?: string;
    taskId: string;
    callId?: string | null;
    gitRef?: string | null;
    filesManifestJson: string;
    now: string;
  },
): string {
  const checkpointId = row.checkpointId ?? randomUUID();
  db.prepare(
    `INSERT INTO checkpoints (checkpoint_id, task_id, call_id, git_ref, files_manifest_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    checkpointId,
    row.taskId,
    row.callId ?? null,
    row.gitRef ?? null,
    row.filesManifestJson,
    row.now,
  );
  return checkpointId;
}

export function updateCheckpointManifest(
  db: SqliteHandle,
  checkpointId: string,
  filesManifestJson: string,
): void {
  db.prepare("UPDATE checkpoints SET files_manifest_json = ? WHERE checkpoint_id = ?").run(
    filesManifestJson,
    checkpointId,
  );
}

export function listCheckpoints(db: SqliteHandle, taskId: string): CheckpointRow[] {
  return db
    .prepare(
      "SELECT * FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, checkpoint_id ASC",
    )
    .all(taskId) as CheckpointRow[];
}

export function getCheckpoint(db: SqliteHandle, checkpointId: string): CheckpointRow | undefined {
  return db.prepare("SELECT * FROM checkpoints WHERE checkpoint_id = ?").get(checkpointId) as
    | CheckpointRow
    | undefined;
}

export function updateTaskMode(
  db: SqliteHandle,
  taskId: string,
  mode: "plan" | "exec",
  now: string,
): void {
  db.prepare("UPDATE tasks SET mode = ?, updated_at = ? WHERE task_id = ?").run(mode, now, taskId);
}

export function updateTaskTitle(
  db: SqliteHandle,
  taskId: string,
  title: string,
  now: string,
): void {
  db.prepare("UPDATE tasks SET title = ?, updated_at = ? WHERE task_id = ?").run(
    title,
    now,
    taskId,
  );
}

export function updateTaskGoal(
  db: SqliteHandle,
  taskId: string,
  goal: string,
  now: string,
): number {
  db.prepare(
    `UPDATE tasks
     SET user_goal = ?, constraints_version = constraints_version + 1, updated_at = ?
     WHERE task_id = ?`,
  ).run(goal, now, taskId);
  const row = db.prepare("SELECT constraints_version FROM tasks WHERE task_id = ?").get(taskId) as
    | { constraints_version: number }
    | undefined;
  return row?.constraints_version ?? 1;
}

export function deactivateMessagesAfter(
  db: SqliteHandle,
  taskId: string,
  agentId: string,
  seq: number,
): number {
  const info = db
    .prepare(
      `UPDATE session_messages
       SET is_active_branch = 0
       WHERE task_id = ? AND agent_id = ? AND seq > ? AND is_active_branch = 1`,
    )
    .run(taskId, agentId, seq);
  return Number(info.changes);
}

export function deactivateAllMessages(db: SqliteHandle, taskId: string): number {
  const info = db
    .prepare("UPDATE session_messages SET is_active_branch = 0 WHERE task_id = ?")
    .run(taskId);
  return Number(info.changes);
}

export interface TodoRow {
  todo_id: string;
  task_id: string;
  position: number;
  content: string;
  status: string;
  updated_at: string;
}

export function listTodos(db: SqliteHandle, taskId: string): TodoRow[] {
  return db
    .prepare("SELECT * FROM todos WHERE task_id = ? ORDER BY position ASC, todo_id ASC")
    .all(taskId) as TodoRow[];
}

export function insertTodo(
  db: SqliteHandle,
  row: {
    todoId?: string;
    taskId: string;
    position: number;
    content: string;
    status?: string;
    now: string;
  },
): string {
  const todoId = row.todoId ?? randomUUID();
  db.prepare(
    `INSERT INTO todos (todo_id, task_id, position, content, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(todoId, row.taskId, row.position, row.content, row.status ?? "pending", row.now);
  return todoId;
}

export function updateTodo(
  db: SqliteHandle,
  todoId: string,
  patch: { content?: string; status?: string; now: string },
): void {
  const current = db.prepare("SELECT * FROM todos WHERE todo_id = ?").get(todoId) as
    | TodoRow
    | undefined;
  if (!current) return;
  db.prepare("UPDATE todos SET content = ?, status = ?, updated_at = ? WHERE todo_id = ?").run(
    patch.content ?? current.content,
    patch.status ?? current.status,
    patch.now,
    todoId,
  );
}

export function deleteTodo(db: SqliteHandle, taskId: string, todoId: string): void {
  db.prepare("DELETE FROM todos WHERE task_id = ? AND todo_id = ?").run(taskId, todoId);
  const rows = listTodos(db, taskId);
  const now = new Date().toISOString();
  for (const [index, row] of rows.entries()) {
    db.prepare("UPDATE todos SET position = ?, updated_at = ? WHERE todo_id = ?").run(
      index + 1000,
      now,
      row.todo_id,
    );
  }
  const shifted = listTodos(db, taskId);
  for (const [index, row] of shifted.entries()) {
    db.prepare("UPDATE todos SET position = ? WHERE todo_id = ?").run(index, row.todo_id);
  }
}

export interface LedgerRow {
  item_id: string;
  task_id: string;
  trust_class: string;
  kind: string;
  text_content: string;
  evidence_pins_json: string;
  depends_on_json: string;
  status: string;
  taint_level: string;
  taint_sources_json: string;
  merged_by: string;
  rev: number;
  revoked_by: string | null;
  revoke_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface ArtifactRow {
  artifact_id: string;
  task_id: string;
  kind: string;
  sha256: string;
  byte_size: number;
  trust_class: string;
  taint_level: string;
  taint_sources_json: string;
  redacted_lines_json: string;
  origin: string;
  tags_json: string;
  created_at: string;
}

export function listLedger(db: SqliteHandle, taskId: string): LedgerRow[] {
  return db
    .prepare(
      "SELECT * FROM ledger_items WHERE task_id = ? AND status = 'active' ORDER BY created_at ASC, item_id ASC",
    )
    .all(taskId) as LedgerRow[];
}

export function listLedgerAll(db: SqliteHandle, taskId: string): LedgerRow[] {
  return db
    .prepare("SELECT * FROM ledger_items WHERE task_id = ? ORDER BY created_at ASC, item_id ASC")
    .all(taskId) as LedgerRow[];
}

export function insertLedger(
  db: SqliteHandle,
  row: {
    itemId?: string;
    taskId: string;
    trustClass: "D" | "F";
    kind: "constraint" | "decision" | "observation" | "assertion";
    text: string;
    taintLevel?: string;
    taintSources?: readonly string[];
    mergedBy?: "user" | "main" | "runtime" | "stage_b";
    dependsOn?: readonly string[] | null;
    evidencePins?: readonly EvidencePin[];
    now: string;
  },
): string {
  const expected = row.kind === "constraint" || row.kind === "decision" ? "D" : "F";
  if (row.trustClass !== expected) {
    throw new StateStoreError(
      "LEDGER_KIND",
      `Ledger kind ${row.kind} cannot be stored as trust ${row.trustClass}.`,
    );
  }
  if (row.dependsOn === null) {
    throw new StateStoreError("LEDGER_DEPENDS", "depends_on cannot be null.");
  }
  const dependsOn = row.dependsOn ?? [];
  const pins = row.evidencePins ?? [];
  for (const pin of pins) {
    if (
      !/^[0-9a-f]{64}$/.test(pin.rangeSha256) ||
      pin.startLine < 1 ||
      pin.endLine < pin.startLine
    ) {
      throw new StateStoreError(
        "LEDGER_PIN",
        "An evidence pin needs a sha256 and a positive line range.",
      );
    }
  }
  const itemId = row.itemId ?? randomUUID();
  const taintLevel = row.taintLevel ?? "none";
  db.prepare(
    `INSERT INTO ledger_items (
      item_id, task_id, trust_class, kind, text_content, evidence_pins_json, depends_on_json,
      taint_level, taint_sources_json, merged_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    itemId,
    row.taskId,
    row.trustClass,
    row.kind,
    row.text,
    JSON.stringify(pins),
    JSON.stringify(dependsOn),
    taintLevel,
    JSON.stringify(row.taintSources ?? []),
    row.mergedBy ?? "user",
    row.now,
    row.now,
  );
  db.prepare(
    `UPDATE tasks
     SET ledger_version = ledger_version + 1,
         constraints_version = constraints_version + ?,
         updated_at = ?
     WHERE task_id = ?`,
  ).run(row.kind === "constraint" ? 1 : 0, row.now, row.taskId);
  for (const pin of pins) {
    insertProvenanceEdge(db, {
      taskId: row.taskId,
      srcType: "artifact",
      srcId: pin.snapshotId,
      dstType: "ledger_item",
      dstId: itemId,
      relation: "verified_by",
      propagatedTaint: taintLevel,
      now: row.now,
    });
  }
  return itemId;
}

export function listArtifacts(db: SqliteHandle, taskId: string): ArtifactRow[] {
  return db
    .prepare("SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at ASC, artifact_id ASC")
    .all(taskId) as ArtifactRow[];
}

export function getArtifact(db: SqliteHandle, artifactId: string): ArtifactRow | undefined {
  return db.prepare("SELECT * FROM artifacts WHERE artifact_id = ?").get(artifactId) as
    | ArtifactRow
    | undefined;
}

export function updateMessageText(db: SqliteHandle, messageId: string, contentText: string): void {
  db.prepare("UPDATE session_messages SET content_text = ? WHERE message_id = ?").run(
    contentText,
    messageId,
  );
}

export function deactivateMessage(db: SqliteHandle, messageId: string): void {
  db.prepare("UPDATE session_messages SET is_active_branch = 0 WHERE message_id = ?").run(
    messageId,
  );
}
