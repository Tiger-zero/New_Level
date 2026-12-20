ALTER TABLE users
  ADD COLUMN retention_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN retention_full_hours integer NOT NULL DEFAULT 24 CHECK (retention_full_hours BETWEEN 1 AND 720),
  ADD COLUMN retention_hourly_days integer NOT NULL DEFAULT 30 CHECK (retention_hourly_days BETWEEN 1 AND 365),
  ADD COLUMN retention_next_run timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT retention_periods CHECK (retention_hourly_days * 24 >= retention_full_hours);

ALTER TABLE page_versions ADD COLUMN pinned boolean NOT NULL DEFAULT false;

-- Pruning a snapshot removes its references only. Assets and other versions remain intact.
ALTER TABLE version_assets
  DROP CONSTRAINT version_assets_page_id_version_fkey,
  ADD CONSTRAINT version_assets_page_id_version_fkey
    FOREIGN KEY (page_id, version) REFERENCES page_versions(page_id, version) ON DELETE CASCADE;

-- A retried save or restore must still identify its original result after pruning.
CREATE TABLE pruned_requests (
  page_id uuid NOT NULL REFERENCES pages,
  request_key text NOT NULL,
  request_hash text,
  version integer NOT NULL,
  PRIMARY KEY (page_id, request_key)
);
