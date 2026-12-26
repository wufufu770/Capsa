-- 0002: task-level authorized scope for network targets (domains / IPs / CIDR).
-- Stored as a JSON array of strings; an empty array means "no scope granted".
ALTER TABLE tasks ADD COLUMN scope_json TEXT NOT NULL DEFAULT '[]';
