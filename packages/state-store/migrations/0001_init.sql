-- Connection PRAGMAs (journal_mode, synchronous, busy_timeout, foreign_keys,
-- user_version) are applied by StateStore.open(), not inside this migration:
-- SQLite rejects most PRAGMAs inside a transaction.

-- 1. tasks: 任务主表与状态机
CREATE TABLE IF NOT EXISTS tasks (
  task_id              TEXT PRIMARY KEY,
  title                TEXT NOT NULL DEFAULT '',
  workspace_realpath   TEXT NOT NULL,
  workspace_dev        INTEGER NOT NULL,
  workspace_ino        INTEGER NOT NULL,
  user_goal            TEXT NOT NULL DEFAULT '',
  mode                 TEXT NOT NULL DEFAULT 'exec'
                       CHECK (mode IN ('plan', 'exec')),
  status               TEXT NOT NULL DEFAULT 'created'
                       CHECK (status IN ('created','running','awaiting_approval','paused','completed','cancelled','failed','quarantined')),
  security_badge       TEXT NOT NULL DEFAULT 'Native Secure'
                       CHECK (security_badge IN ('Native Secure','External Isolated','Limited')),
  constraints_version  INTEGER NOT NULL DEFAULT 1 CHECK (constraints_version >= 1),
  ledger_version       INTEGER NOT NULL DEFAULT 0 CHECK (ledger_version >= 0),
  breaker_tripped      INTEGER NOT NULL DEFAULT 0 CHECK (breaker_tripped IN (0, 1)),
  max_spawns           INTEGER NOT NULL DEFAULT 4 CHECK (max_spawns >= 0),
  spawns_used          INTEGER NOT NULL DEFAULT 0 CHECK (spawns_used >= 0),
  total_cost_usd       REAL NOT NULL DEFAULT 0.0 CHECK (total_cost_usd >= 0.0),
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_realpath, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

-- 2. artifacts: 单轨脱敏 CAS 元数据与 Manifest
CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id          TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  kind                 TEXT NOT NULL
                       CHECK (kind IN ('file_snapshot','subset_snapshot','tool_output','diff','plan','image','user_paste','project_doc','handoff_raw','other')),
  sha256               TEXT NOT NULL CHECK (length(sha256) = 64),
  byte_size            INTEGER NOT NULL CHECK (byte_size >= 0),
  trust_class          TEXT NOT NULL CHECK (trust_class IN ('L0','D','L2','F','L3')),
  taint_level          TEXT NOT NULL DEFAULT 'none'
                       CHECK (taint_level IN ('none','internal','restricted')),
  taint_sources_json   TEXT NOT NULL DEFAULT '[]',
  redacted_lines_json  TEXT NOT NULL DEFAULT '[]',
  origin               TEXT NOT NULL,
  tags_json            TEXT NOT NULL DEFAULT '[]',
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task_kind ON artifacts(task_id, kind);
CREATE INDEX IF NOT EXISTS idx_artifacts_sha256 ON artifacts(sha256);

-- 3. session_messages: 每 Agent 对话与分项 Usage + 污点元数据
CREATE TABLE IF NOT EXISTS session_messages (
  message_id           TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  agent_id             TEXT NOT NULL,
  parent_message_id    TEXT REFERENCES session_messages(message_id) ON DELETE SET NULL,
  seq                  INTEGER NOT NULL CHECK (seq >= 0),
  role                 TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
  trust_class          TEXT NOT NULL CHECK (trust_class IN ('L0','D','L2','F','L3')),
  taint_level          TEXT NOT NULL DEFAULT 'none'
                       CHECK (taint_level IN ('none','internal','restricted')),
  taint_sources_json   TEXT NOT NULL DEFAULT '[]',
  content_text         TEXT,
  content_artifact_id  TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  provider_id          TEXT,
  model_id             TEXT,
  egress_class         TEXT CHECK (egress_class IS NULL OR egress_class IN ('local','private_enterprise','public_cloud')),
  input_tokens         INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens        INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  reasoning_tokens     INTEGER NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  cached_tokens        INTEGER NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
  retry_tokens         INTEGER NOT NULL DEFAULT 0 CHECK (retry_tokens >= 0),
  cost_usd             REAL NOT NULL DEFAULT 0.0 CHECK (cost_usd >= 0.0),
  is_active_branch     INTEGER NOT NULL DEFAULT 1 CHECK (is_active_branch IN (0, 1)),
  created_at           TEXT NOT NULL,
  UNIQUE (task_id, agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_task_agent ON session_messages(task_id, agent_id, is_active_branch, seq);

-- 4. tool_calls: 两阶段副作用提交与四类幂等记录
CREATE TABLE IF NOT EXISTS tool_calls (
  call_id              TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  agent_id             TEXT NOT NULL,
  call_seq             INTEGER NOT NULL CHECK (call_seq >= 0),
  idempotency_key      TEXT NOT NULL UNIQUE,
  idempotency_class    TEXT NOT NULL
                       CHECK (idempotency_class IN ('pure_read','locally_idempotent','externally_idempotent','non_idempotent')),
  tool_name            TEXT NOT NULL,
  args_json            TEXT NOT NULL,
  status               TEXT NOT NULL
                       CHECK (status IN ('pending_exec','completed','failed','denied','unknown_outcome')),
  deny_reason          TEXT,
  result_artifact_id   TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  taint_level          TEXT NOT NULL DEFAULT 'none'
                       CHECK (taint_level IN ('none','internal','restricted')),
  started_at           TEXT NOT NULL,
  finished_at          TEXT,
  UNIQUE (task_id, agent_id, call_seq)
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_pending ON tool_calls(task_id, status);

-- 5. audit: 追加式哈希链审计表
CREATE TABLE IF NOT EXISTS audit (
  audit_seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  agent_id             TEXT NOT NULL,
  event_type           TEXT NOT NULL,
  policy_sha256        TEXT NOT NULL CHECK (length(policy_sha256) = 64),
  payload_json         TEXT NOT NULL,
  prev_hash            TEXT NOT NULL CHECK (length(prev_hash) = 64),
  row_hash             TEXT NOT NULL UNIQUE CHECK (length(row_hash) = 64),
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_task ON audit(task_id, audit_seq);

-- audit is append-only: no UPDATE, no DELETE (hash chain integrity)
CREATE TRIGGER IF NOT EXISTS audit_no_update
BEFORE UPDATE ON audit
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_no_delete
BEFORE DELETE ON audit
BEGIN
  SELECT RAISE(ABORT, 'audit is append-only');
END;

-- 6. grants: 审批队列与会话级授权
CREATE TABLE IF NOT EXISTS grants (
  grant_id             TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  scope_pattern        TEXT NOT NULL,
  action_kind          TEXT NOT NULL,
  decision             TEXT NOT NULL CHECK (decision IN ('allow_once','allow_ttl','deny','deny_with_reason')),
  reason               TEXT,
  expires_at           TEXT,
  revoked_at           TEXT,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grants_task_active ON grants(task_id, revoked_at, expires_at);

-- 7. checkpoints: 工作区写前检查点
CREATE TABLE IF NOT EXISTS checkpoints (
  checkpoint_id        TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  call_id              TEXT REFERENCES tool_calls(call_id) ON DELETE SET NULL,
  git_ref              TEXT,
  files_manifest_json  TEXT NOT NULL,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_task ON checkpoints(task_id, created_at DESC);

-- 8. provenance_edges: 轻量数据溯源与污点传播边
CREATE TABLE IF NOT EXISTS provenance_edges (
  edge_id              INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  src_type             TEXT NOT NULL CHECK (src_type IN ('artifact','message','tool_call','ledger_item')),
  src_id               TEXT NOT NULL,
  dst_type             TEXT NOT NULL CHECK (dst_type IN ('artifact','message','tool_call','ledger_item')),
  dst_id               TEXT NOT NULL,
  relation             TEXT NOT NULL CHECK (relation IN ('read_into','derived_from','summarized_into','verified_by')),
  propagated_taint     TEXT NOT NULL CHECK (propagated_taint IN ('none','internal','restricted')),
  created_at           TEXT NOT NULL,
  UNIQUE (task_id, src_type, src_id, dst_type, dst_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_prov_dst ON provenance_edges(task_id, dst_type, dst_id);

-- 9. todos: 结构化任务进度步骤
CREATE TABLE IF NOT EXISTS todos (
  todo_id              TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  position             INTEGER NOT NULL CHECK (position >= 0),
  content              TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','in_progress','completed','cancelled')),
  updated_at           TEXT NOT NULL,
  UNIQUE (task_id, position)
);

-- 10. slots: 槽位账本与 Branch 元数据
CREATE TABLE IF NOT EXISTS slots (
  slot_id              TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  spawn_seq            INTEGER NOT NULL CHECK (spawn_seq >= 1),
  branch_id            TEXT NOT NULL UNIQUE,
  branch_kind          TEXT NOT NULL CHECK (branch_kind IN ('readonly','write','reviewer')),
  status               TEXT NOT NULL
                       CHECK (status IN ('allocated','running','completed','cancelled','failed','timed_out')),
  basis_constraints_v  INTEGER NOT NULL CHECK (basis_constraints_v >= 1),
  basis_snapshot_id    TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  capsule_artifact_id  TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  created_at           TEXT NOT NULL,
  released_at          TEXT,
  UNIQUE (task_id, spawn_seq)
);
CREATE INDEX IF NOT EXISTS idx_slots_task_status ON slots(task_id, status);

-- 11. ledger_items: 统一 D (constraint/decision) 与 F (observation/assertion) 账本
CREATE TABLE IF NOT EXISTS ledger_items (
  item_id              TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  trust_class          TEXT NOT NULL CHECK (trust_class IN ('D','F')),
  kind                 TEXT NOT NULL
                       CHECK (kind IN ('constraint','decision','observation','assertion')),
  text_content         TEXT NOT NULL,
  evidence_pins_json   TEXT NOT NULL DEFAULT '[]',
  depends_on_json      TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','needs_reverify','superseded','revoked')),
  taint_level          TEXT NOT NULL DEFAULT 'none'
                       CHECK (taint_level IN ('none','internal','restricted')),
  taint_sources_json   TEXT NOT NULL DEFAULT '[]',
  merged_by            TEXT NOT NULL CHECK (merged_by IN ('user','main','runtime','stage_b')),
  rev                  INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
  revoked_by           TEXT,
  revoke_reason        TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  CHECK (
    (trust_class = 'D' AND kind IN ('constraint','decision')) OR
    (trust_class = 'F' AND kind IN ('observation','assertion'))
  )
);
CREATE INDEX IF NOT EXISTS idx_ledger_task_active ON ledger_items(task_id, status, trust_class);

-- 12. handoffs: Handoff Package + Stage A 验证 + 独立 Stage B 裁决
CREATE TABLE IF NOT EXISTS handoffs (
  handoff_id           TEXT PRIMARY KEY,
  task_id              TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  branch_id            TEXT NOT NULL REFERENCES slots(branch_id) ON DELETE CASCADE,
  raw_artifact_id      TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  claims_json          TEXT NOT NULL,
  stage_a_json         TEXT,
  stage_b_json         TEXT,
  verdict              TEXT NOT NULL DEFAULT 'pending'
                       CHECK (verdict IN ('pending','accepted','partial','deferred','rejected')),
  created_at           TEXT NOT NULL,
  resolved_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_handoffs_task ON handoffs(task_id, verdict);
