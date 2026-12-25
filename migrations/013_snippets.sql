-- The ordered library belongs to the owner. Inserting a list makes an
-- independent copy with new block IDs, never a cross-page dependency.
ALTER TABLE users
    ADD COLUMN snippet_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN list_snippets jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(list_snippets) = 'array' AND jsonb_array_length(list_snippets) <= 64);
