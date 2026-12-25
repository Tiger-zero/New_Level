-- A room exists only for the lifetime of one editable share and one
-- document lineage. Yjs state survives a clean history checkpoint. The
-- pending JSON is the source for reads until it becomes an immutable version.
CREATE TABLE live_documents (
  page_id uuid PRIMARY KEY REFERENCES pages ON DELETE CASCADE,
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  seq bigint NOT NULL DEFAULT 0 CHECK (seq >= 0),
  state bytea,
  pending jsonb,
  guest boolean NOT NULL DEFAULT false,
  asset_ids uuid[] NOT NULL DEFAULT '{}',
  CHECK ((seq=0) = (state IS NULL)),
  CHECK (pending IS NOT NULL OR NOT guest)
);

-- A visitor can only fetch or reference assets in the *current* document,
-- even between a keystroke and its history checkpoint.
CREATE VIEW current_page_assets AS
  SELECT p.id AS page_id, v.asset_id
    FROM pages p JOIN version_assets v ON (v.page_id,v.version)=(p.id,p.head_version)
    WHERE NOT EXISTS (SELECT FROM live_documents d WHERE d.page_id=p.id AND d.pending IS NOT NULL)
  UNION ALL
  SELECT page_id, unnest(asset_ids) FROM live_documents WHERE pending IS NOT NULL;
