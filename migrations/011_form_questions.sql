-- Keep the original label array and order. Empty metadata denotes the old
-- all-required text form; typed forms snapshot their definitions on submission.
ALTER TABLE page_forms
    ADD COLUMN questions jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_array_length(questions) IN (0, cardinality(fields)));
ALTER TABLE form_responses
    ADD COLUMN questions jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_array_length(questions) IN (0, cardinality(fields)));
CREATE INDEX comments_by_block ON page_comments(page_id,block_id,id) WHERE block_id IS NOT NULL;
