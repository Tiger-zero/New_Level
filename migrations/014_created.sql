-- A retained later revision is not evidence of the creation date.
ALTER TABLE pages ADD COLUMN created_at timestamptz;
UPDATE pages p SET created_at = v.created_at
FROM page_versions v WHERE v.page_id = p.id AND v.version = 1;
ALTER TABLE pages ALTER COLUMN created_at SET DEFAULT now();
