package server

import (
	"context"
	"github.com/jackc/pgx/v5"
	"net/http"
)

type restoreScope struct {
	Destination string `json:"destination"`
	Count       int    `json:"count"`
	Token       string `json:"token"`
}

// An explicit confirmation covers exactly this batch, subtree and parent.
// A separately deleted child must never reappear with its parent.
func recoveryScope(ctx context.Context, tx pgx.Tx, owner, id string) (restoreScope, error) {
	var scope restoreScope
	var signature string
	err := tx.QueryRow(ctx, `WITH RECURSIVE tree AS (
        SELECT id,parent_id,delete_batch FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NOT NULL
        UNION ALL SELECT p.id,p.parent_id,p.delete_batch FROM pages p JOIN tree t ON t.id=p.parent_id
         WHERE p.delete_batch=t.delete_batch AND p.owner_id=$2
    ) SELECT COALESCE(parent.title,'根目录'),(SELECT count(*) FROM tree),
        root.delete_batch::text || COALESCE(parent.id::text,'') || COALESCE(parent.title,'') ||
        (SELECT string_agg(id::text,',' ORDER BY id) FROM tree)
        FROM tree root LEFT JOIN pages parent ON parent.id=root.parent_id AND parent.deleted_at IS NULL
        WHERE root.id=$1`, id, owner).Scan(&scope.Destination, &scope.Count, &signature)
	scope.Token = sessionDigest(signature)
	return scope, pageError(err)
}
func (a *App) planRecovery(w http.ResponseWriter, r *http.Request) error {
	var scope restoreScope
	err := a.write(r.Context(), func(tx pgx.Tx) error {
		var err error
		scope, err = recoveryScope(r.Context(), tx, ownerID(r), r.PathValue("id"))
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, scope)
}
