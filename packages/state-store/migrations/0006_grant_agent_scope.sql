-- Bind session approval grants to the specific agent_id (no cross-agent reuse).
ALTER TABLE grants ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'main';
CREATE INDEX IF NOT EXISTS idx_grants_task_agent_scope ON grants(task_id, agent_id, scope_pattern, action_kind);
