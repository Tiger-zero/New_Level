-- A transcription belongs to an owner's upload, not its bytes or a public
-- document. Reusing a file on multiple pages shares the private search entry.
ALTER TABLE assets ADD COLUMN ocr_text text NOT NULL DEFAULT '';
CREATE INDEX assets_ocr_search ON assets USING gin (lower(ocr_text) gin_trgm_ops) WHERE ocr_text <> '';
ALTER TABLE blocks ADD COLUMN image_asset uuid;
CREATE INDEX blocks_image_source ON blocks(image_asset) WHERE image_asset IS NOT NULL;
WITH images AS (
    SELECT p.id AS page_id, item->'attrs'->>'id' AS id,
      COALESCE(item->'attrs'->>'assetId',
        NULLIF(substr(item->'attrs'->>'src',13),''),
        substr(item->'attrs'->>'href',13)) AS asset
    FROM pages p
    JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
    LEFT JOIN live_documents d ON d.page_id=p.id
    CROSS JOIN LATERAL jsonb_path_query(COALESCE(d.pending,v.doc),
        '$.** ? (@.type == "image")') AS item
    WHERE EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=p.id AND b.type='image')
)
UPDATE blocks b SET image_asset=i.asset::uuid FROM images i
WHERE b.page_id=i.page_id AND b.id::text=lower(i.id) AND b.type='image';
