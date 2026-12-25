-- Page references live on their source blocks. The source block ID locates
-- the exact paragraph. Only the saved link needs the destination fragment.
-- Keep links to temporarily unavailable pages and check both owners on read.
ALTER TABLE blocks ADD COLUMN linked_pages uuid[] NOT NULL DEFAULT '{}';

-- Rebuild from current documents, including committed live edits that have
-- not yet reached a history checkpoint. Multiple formatted runs count once.
WITH links AS (
    SELECT p.id AS source, lower(node #>> '{attrs,id}') AS block,
           (substring(mark #>> '{attrs,href}' FROM 4 FOR 36))::uuid AS destination
    FROM pages p
    JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
    LEFT JOIN live_documents d ON d.page_id=p.id
    CROSS JOIN LATERAL jsonb_path_query(coalesce(d.pending,v.doc),
        '$.** ? (@.type == "paragraph" || @.type == "heading")') node
    CROSS JOIN LATERAL jsonb_path_query(node,'$.content[*].marks[*] ? (@.type == "link")') mark
    WHERE (mark #>> '{attrs,href}') ~ '^/p/[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}($|#b-)'
), grouped AS (
    SELECT source,block,array_agg(DISTINCT destination ORDER BY destination) AS destinations
    FROM links GROUP BY source,block
)
UPDATE blocks b SET linked_pages=g.destinations
FROM grouped g WHERE b.page_id=g.source AND b.id::text=g.block;

CREATE INDEX blocks_linked_pages ON blocks USING gin(linked_pages);
