-- 0008: Session Tree branch relationships.
-- A session is a task. This table records where a session was branched from;
-- message history itself stays per-task (copied, never shared mutably).
-- Every statement is idempotent (IF NOT EXISTS), so re-running is harmless.
-- Tasks without a row are treated as root sessions (parent NULL, status active),
-- which keeps sessions created before this migration fully usable.
CREATE TABLE IF NOT EXISTS session_tree (
  session_id        TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
  parent_session_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
  fork_from_seq     INTEGER CHECK (fork_from_seq IS NULL OR fork_from_seq >= -1),
  branch_name       TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at        INTEGER NOT NULL,
  archived_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_session_tree_parent ON session_tree(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_session_tree_status ON session_tree(status);
