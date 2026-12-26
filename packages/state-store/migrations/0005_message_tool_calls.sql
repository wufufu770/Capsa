-- 0005: persist structured assistant tool_calls so resume restores native tool protocol.
ALTER TABLE session_messages ADD COLUMN tool_calls_json TEXT;
