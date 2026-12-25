CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  retention_enabled boolean NOT NULL DEFAULT false,
  retention_full_hours integer NOT NULL DEFAULT 24 CHECK (retention_full_hours BETWEEN 1 AND 720),
  retention_hourly_days integer NOT NULL DEFAULT 30 CHECK (retention_hourly_days BETWEEN 1 AND 365),
  retention_next_run timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT retention_periods CHECK (retention_hourly_days * 24 >= retention_full_hours)
);
CREATE TABLE pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  parent_id uuid REFERENCES pages,
  position bigint NOT NULL,
  title text NOT NULL,
  head_version integer NOT NULL DEFAULT 1 CHECK (head_version > 0),
  deleted_at timestamptz,
  delete_batch uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((deleted_at IS NULL) = (delete_batch IS NULL))
);
CREATE INDEX pages_tree ON pages(owner_id,parent_id,position,id);
CREATE INDEX pages_search ON pages USING gin (lower(title) gin_trgm_ops) WHERE deleted_at IS NULL;
CREATE TABLE page_versions (
  page_id uuid NOT NULL REFERENCES pages,
  version integer NOT NULL,
  doc jsonb NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  pinned boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  request_key text,
  request_hash text,
  PRIMARY KEY(page_id,version),
  UNIQUE(page_id,request_key)
);
ALTER TABLE pages ADD CONSTRAINT head_revision FOREIGN KEY(id,head_version)
  REFERENCES page_versions(page_id,version) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE blocks (
  id uuid PRIMARY KEY,
  page_id uuid NOT NULL REFERENCES pages,
  ordinal integer NOT NULL,
  type text NOT NULL,
  body text NOT NULL
);
CREATE INDEX blocks_page ON blocks(page_id,ordinal);
CREATE INDEX blocks_search ON blocks USING gin (lower(body) gin_trgm_ops);
CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users,
  name text NOT NULL,
  mime text NOT NULL,
  size bigint NOT NULL CHECK(size >= 0),
  sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$')
);
CREATE INDEX assets_hash ON assets(sha256);

CREATE TABLE version_assets (
  page_id uuid NOT NULL,
  version integer NOT NULL,
  asset_id uuid NOT NULL REFERENCES assets,
  PRIMARY KEY(page_id,version,asset_id),
  FOREIGN KEY(page_id,version) REFERENCES page_versions(page_id,version) ON DELETE CASCADE
);
CREATE INDEX version_assets_asset ON version_assets(asset_id);

CREATE TABLE auth_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX auth_sessions_expire ON auth_sessions(expires_at);

-- A retried save or restore must still identify its original result after pruning.
CREATE TABLE pruned_requests (
  page_id uuid NOT NULL REFERENCES pages,
  request_key text NOT NULL,
  request_hash text,
  version integer NOT NULL,
  PRIMARY KEY (page_id, request_key)
);

CREATE TABLE pending_setup (
  singleton boolean PRIMARY KEY CHECK (singleton),
  token_hash bytea
);
INSERT INTO pending_setup (singleton) VALUES (true);

CREATE TABLE backup_settings (
  singleton boolean PRIMARY KEY CHECK (singleton),
  instance_id uuid NOT NULL DEFAULT gen_random_uuid(),
  admin_id uuid REFERENCES users ON DELETE SET NULL,
  awaiting_admin boolean NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  scheduled_time text NOT NULL DEFAULT '03:00' CHECK (scheduled_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  time_zone text NOT NULL DEFAULT 'Asia/Shanghai',
  keep_days integer NOT NULL DEFAULT 7 CHECK (keep_days BETWEEN 1 AND 365),
  attempted_on date
);

INSERT INTO backup_settings(singleton,awaiting_admin) VALUES (true,true);

-- New workspaces initialize exactly one account through the CLI or setup form.
-- A multi-row first insert and deletion of an administrator both fail closed.
CREATE FUNCTION assign_first_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE backup_settings
  SET admin_id=(SELECT min(id::text)::uuid FROM users HAVING count(*)=1), awaiting_admin=false
  WHERE awaiting_admin AND EXISTS (SELECT 1 FROM users);
  RETURN NULL;
END;
$$;
CREATE TRIGGER first_admin AFTER INSERT ON users FOR EACH STATEMENT EXECUTE FUNCTION assign_first_admin();

-- Only a successful entry in this installation's ledger authorizes expiry.
CREATE TABLE backup_runs (
  id text PRIMARY KEY,
  instance_id uuid NOT NULL,
  started_at timestamptz,
  finished_at timestamptz DEFAULT clock_timestamp(),
  automatic boolean NOT NULL,
  ok boolean NOT NULL,
  message text NOT NULL,
  manifest_hash text,
  expired_at timestamptz,
  CHECK (finished_at IS NOT NULL OR (started_at IS NOT NULL AND NOT ok)),
  CHECK (NOT ok OR manifest_hash IS NOT NULL)
);
CREATE INDEX backup_run_time ON backup_runs(instance_id,finished_at DESC);
CREATE UNIQUE INDEX backup_in_progress ON backup_runs(instance_id) WHERE finished_at IS NULL;
