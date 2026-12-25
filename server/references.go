package server

import (
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"
)

func (a *App) backlinks(w http.ResponseWriter, r *http.Request) error {
	var offset int64
	if raw := r.URL.Query().Get("offset"); raw != "" {
		var err error
		offset, err = strconv.ParseInt(raw, 10, 32)
		if err != nil || offset < 0 {
			return fail(400, "反向引用起始位置无效")
		}
	}
	// The target may have moved to trash since the workspace loaded. Gate
	// both ends in the same query, even if the source knows a foreign UUID.
	rows, err := a.db.Query(r.Context(), `
        SELECT p.id,b.id,p.title,left(b.body,160)
        FROM pages target
        JOIN blocks b ON b.linked_pages @> ARRAY[target.id]
        JOIN pages p ON b.page_id=p.id AND p.owner_id=target.owner_id
        WHERE target.id=$1 AND target.owner_id=$2 AND target.deleted_at IS NULL
          AND p.id<>target.id AND p.deleted_at IS NULL
        ORDER BY p.title,p.id,b.ordinal LIMIT 51 OFFSET $3`, r.PathValue("id"), ownerID(r), offset)
	if err != nil {
		return err
	}
	hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
	if err != nil {
		return err
	}
	return respond(w, 200, M{"hits": hits[:min(50, len(hits))], "more": len(hits) > 50})
}

// Bound fan-out at each step, not just the final response. Include the edges
// between selected nodes as well as the tree used to discover them. The same
// statement checks visibility during traversal and when presenting titles.
func (a *App) pageGraph(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	depth := 1
	if q.Get("depth") == "2" {
		depth = 2
	}
	var result []byte
	err := a.db.QueryRow(r.Context(), `
        WITH RECURSIVE visible AS NOT MATERIALIZED (
            SELECT id,title,parent_id FROM pages WHERE owner_id=$1 AND deleted_at IS NULL
        ), walk(id,depth) AS (
            SELECT id,0 FROM visible WHERE id=$2
            UNION
            SELECT near.id,w.depth+1 FROM walk w
            CROSS JOIN LATERAL (
                SELECT v.id FROM visible v JOIN (
                    SELECT parent_id AS id FROM visible WHERE $4 AND id=w.id
                    UNION SELECT id FROM visible WHERE $4 AND parent_id=w.id
                    UNION SELECT unnest(linked_pages) FROM blocks WHERE $5 AND page_id=w.id
                    UNION SELECT page_id FROM blocks WHERE $5 AND linked_pages @> ARRAY[w.id]
                ) neighbor ON v.id=neighbor.id
                WHERE v.id<>w.id ORDER BY v.title,v.id LIMIT 33
            ) near WHERE w.depth<$3
        ), selected AS (
            SELECT v.id,v.title,v.parent_id,min(w.depth) AS depth
            FROM walk w JOIN visible v ON w.id=v.id
            GROUP BY v.id,v.title,v.parent_id ORDER BY depth,v.title,v.id LIMIT 33
        ), nodes AS (
            SELECT * FROM selected ORDER BY depth,title,id LIMIT 32
        ), edges AS (
            SELECT p.id AS src,c.id AS dst,'tree' AS kind
            FROM nodes p JOIN nodes c ON c.parent_id=p.id WHERE $4
            UNION
            SELECT s.id,d.id,'link' FROM nodes s JOIN blocks b ON b.page_id=s.id
            JOIN nodes d ON b.linked_pages @> ARRAY[d.id] WHERE $5 AND s.id<>d.id
        )
        SELECT jsonb_build_object(
            'nodes',(SELECT jsonb_agg(jsonb_build_object('id',id,'title',title,'depth',depth) ORDER BY depth,title,id) FROM nodes),
            'edges',COALESCE((SELECT jsonb_agg(edges ORDER BY kind,src,dst) FROM edges),'[]'::jsonb),
            'limited',(SELECT count(*)>32 FROM selected)
        ) WHERE EXISTS (SELECT FROM nodes)`, ownerID(r), r.PathValue("id"), depth, q.Get("tree") != "0", q.Get("links") != "0").Scan(&result)
	if err != nil {
		return pageError(err)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, err = w.Write(result)
	return err
}
