CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL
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
  FOREIGN KEY(page_id,version) REFERENCES page_versions(page_id,version)
);
CREATE INDEX version_assets_asset ON version_assets(asset_id);
