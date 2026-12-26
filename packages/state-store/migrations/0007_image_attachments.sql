-- 0007: Structured multimodal message parts and image attachments
-- Message content_parts_json stores only structured text + CAS artifact references (never raw base64).
ALTER TABLE session_messages ADD COLUMN content_parts_json TEXT;

CREATE TABLE IF NOT EXISTS image_attachments (
  attachment_id TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  message_id    TEXT,
  artifact_id   TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  width         INTEGER,
  height        INTEGER,
  sha256        TEXT NOT NULL,
  source_path   TEXT,
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_image_attachments_task ON image_attachments(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_image_attachments_artifact ON image_attachments(artifact_id);
CREATE INDEX IF NOT EXISTS idx_image_attachments_message ON image_attachments(message_id);
