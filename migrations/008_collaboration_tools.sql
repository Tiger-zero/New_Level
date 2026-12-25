-- A form link can never authorize body edits, discussion or live sessions.
ALTER TABLE pages DROP CONSTRAINT pages_share_mode_check,
    ADD CONSTRAINT pages_share_mode_check CHECK (share_mode IN ('read','write','form'));

-- A removed paragraph must not delete its discussion or bind it to a
-- similarly worded paragraph. Earlier quotes have no anchor.
ALTER TABLE page_comments ADD COLUMN block_id uuid;
CREATE INDEX open_page_comments ON page_comments(page_id, grant_hash) WHERE NOT resolved;
