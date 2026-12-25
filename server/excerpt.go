package server

import (
	"net/http"
	"time"
)

// A mirror is a single owner-only lookup. Never dereference links here,
// and do not expose this projection to the anonymous share endpoints.
func (a *App) excerpt(w http.ResponseWriter, r *http.Request) error {
	var title, body string
	var at time.Time
	page, block := r.PathValue("id"), r.PathValue("block")
	if !validUUID(page) || !validUUID(block) {
		return fail(404, "来源已不可用")
	}
	err := a.db.QueryRow(r.Context(), `SELECT p.title,b.body,p.updated_at
        FROM pages p JOIN blocks b ON b.page_id=p.id
        WHERE p.id=$1 AND b.id=$2 AND p.owner_id=$3 AND p.deleted_at IS NULL
          AND b.type IN ('paragraph','heading','codeBlock')
          AND NOT (b.body='嵌入原文' AND cardinality(b.linked_pages)>0)`, page, block, ownerID(r)).Scan(&title, &body, &at)
	if err != nil {
		return pageError(err)
	}
	return respond(w, 200, M{"title": title, "text": body, "updatedAt": at})
}
