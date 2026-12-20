-- A NULL finish time represents an in-progress backup. Existing entries are
-- finished runs, so only new claims need to record their start time.
ALTER TABLE backup_runs
  ADD COLUMN started_at timestamptz,
  ALTER COLUMN finished_at DROP NOT NULL,
  ADD CHECK (finished_at IS NOT NULL OR (started_at IS NOT NULL AND NOT ok));

CREATE UNIQUE INDEX backup_in_progress ON backup_runs(instance_id)
  WHERE finished_at IS NULL;
