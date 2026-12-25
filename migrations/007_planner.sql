-- Preferences belong to the owner, not to a browser or a shared page.
ALTER TABLE users
    ADD COLUMN daily_parent_id uuid REFERENCES pages ON DELETE SET NULL,
    ADD COLUMN daily_template_id uuid REFERENCES pages ON DELETE SET NULL;

-- Use the existing block index for tasks. The following paragraph already
-- contains the task label, without child tasks or duplicated search hits.
ALTER TABLE blocks ADD COLUMN task_done boolean NOT NULL DEFAULT false;
CREATE INDEX blocks_tasks ON blocks(page_id,ordinal) WHERE type='taskItem';

-- Existing workspaces may have a more recent, uncheckpointed Yjs document.
WITH tasks AS (
    SELECT p.id AS page_id, item->'attrs'->>'id' AS id
    FROM pages p
    JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
    LEFT JOIN live_documents d ON d.page_id=p.id
    CROSS JOIN LATERAL jsonb_path_query(COALESCE(d.pending,v.doc),
        '$.** ? (@.type == "taskItem" && @.attrs.checked == true)') AS item
    WHERE EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=p.id AND b.type='taskItem')
)
UPDATE blocks b SET task_done=true FROM tasks t
WHERE b.page_id=t.page_id AND b.id::text=lower(t.id) AND b.type='taskItem';
