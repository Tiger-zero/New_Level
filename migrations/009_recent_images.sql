-- Legacy files have no upload date. Order them by the latest archived use.
ALTER TABLE assets ADD COLUMN used_at timestamptz;
UPDATE assets a SET used_at=history.last_use FROM (
  SELECT va.asset_id,max(v.created_at) AS last_use
  FROM version_assets va JOIN page_versions v USING(page_id,version)
  GROUP BY va.asset_id
) history WHERE a.id=history.asset_id;
ALTER TABLE assets ALTER COLUMN used_at SET DEFAULT now();
CREATE INDEX assets_recent ON assets(owner_id,used_at DESC NULLS LAST,id);
