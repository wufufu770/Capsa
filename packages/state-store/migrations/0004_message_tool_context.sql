-- 0004: keep tool-call correlation and reasoning across resume.
ALTER TABLE session_messages ADD COLUMN tool_call_id TEXT;
ALTER TABLE session_messages ADD COLUMN tool_name TEXT;
ALTER TABLE session_messages ADD COLUMN reasoning TEXT;
