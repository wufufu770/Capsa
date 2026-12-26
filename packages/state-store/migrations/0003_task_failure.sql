-- 0003: persist the latest task failure so sessions can explain failed runs.
ALTER TABLE tasks ADD COLUMN failure_code TEXT;
ALTER TABLE tasks ADD COLUMN failure_message TEXT;
ALTER TABLE tasks ADD COLUMN failed_tool TEXT;
