-- Existing completed items keep their checked bit. Empty strings mean an
-- ordinary open task and no date, including tasks created by older editors.
ALTER TABLE blocks
    ADD COLUMN task_state text NOT NULL DEFAULT '' CHECK (task_state IN ('','doing','cancelled')),
    ADD COLUMN task_date text NOT NULL DEFAULT '';

-- Reminders belong to the owner and never enter the shared editor document.
-- The rebuildable blocks index is not a suitable foreign key target.
CREATE TABLE task_reminders (
    page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
    block_id uuid NOT NULL,
    remind_at timestamptz NOT NULL,
    PRIMARY KEY (page_id,block_id)
);
CREATE INDEX task_reminders_due ON task_reminders(remind_at);
