-- One grant per page. Rotating, revoking and saving all serialize on this row.
-- Restoring an old backup changes backup_settings.instance_id, so its grants
-- cannot become valid again. Only the digest of the random link is stored.
ALTER TABLE pages
    ADD COLUMN share_token_hash text,
    ADD COLUMN share_mode text CHECK (share_mode IN ('read','write')),
    ADD COLUMN share_instance_id uuid,
    ADD CONSTRAINT valid_share CHECK (
      (share_token_hash IS NULL AND share_mode IS NULL AND share_instance_id IS NULL) OR
      (share_token_hash IS NOT NULL AND share_mode IS NOT NULL AND share_instance_id IS NOT NULL AND deleted_at IS NULL)
    );
CREATE UNIQUE INDEX pages_share_token ON pages(share_token_hash) WHERE share_token_hash IS NOT NULL;
ALTER TABLE page_versions ADD COLUMN guest boolean NOT NULL DEFAULT false;
