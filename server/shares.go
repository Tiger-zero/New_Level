package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

func (a *App) registerShares(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/pages/{id}/share", a.handle(a.getShare))
	mux.HandleFunc("PUT /api/pages/{id}/share", a.handle(a.changeShare))
	mux.HandleFunc("DELETE /api/pages/{id}/share", a.handle(a.changeShare))
	// These routes intentionally do not authenticate cookies. Even owners
	// visiting a link must stay within its scope and current permissions.
	mux.HandleFunc("GET /api/share", public(a.sharedPage))
	mux.HandleFunc("GET /api/share/status", public(a.sharedStatus))
	mux.HandleFunc("PUT /api/share/content", public(a.saveSharedPage))
	mux.HandleFunc("GET /api/share/assets/{id}", public(a.sharedAsset))
	a.registerFeedback(mux)
}

func (a *App) getShare(w http.ResponseWriter, r *http.Request) error {
	var mode string
	var version, unresolved int
	err := a.db.QueryRow(r.Context(), `SELECT head_version, (SELECT count(*) FROM page_comments WHERE page_id=p.id AND NOT resolved), CASE WHEN share_instance_id=`+instanceField+`
	    THEN share_mode ELSE 'off' END
	    FROM pages p WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL`, r.PathValue("id"), ownerID(r)).Scan(&version, &unresolved, &mode)
	if err != nil {
		return pageError(err)
	}
	return respond(w, 200, a.shareStatus(mode, version, unresolved))
}

func (a *App) changeShare(w http.ResponseWriter, r *http.Request) error {
	var mode, digest *string
	result := M{"mode": "off"}
	if r.Method == http.MethodPut {
		var body struct {
			Mode     string `json:"mode"`
			FormOnly bool   `json:"formOnly"`
		}
		if err := decode(r, &body); err != nil {
			return err
		}
		if body.Mode != "read" && body.Mode != "write" {
			return fail(400, "请选择只读或读写权限")
		}
		if body.FormOnly {
			if body.Mode != "write" {
				return fail(400, "请先选择允许读写，再限制为仅允许提交表单")
			}
			body.Mode = "form"
		}
		// Never elevate or reactivate an earlier link, even when its mode
		// matches. The secret is returned only to this creating request.
		token := base64.RawURLEncoding.EncodeToString(randomBytes(32))
		hash := sessionDigest(token)
		mode, digest = &body.Mode, &hash
		result = M{"mode": body.Mode, "token": token}
	}
	var rooms []string
	ctx := r.Context()
	err := a.write(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE pages SET share_mode=$3, share_token_hash=$4,
		    share_instance_id=CASE WHEN $4::text IS NOT NULL THEN `+instanceField+` END
		    WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL`, r.PathValue("id"), ownerID(r), mode, digest)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return pageError(pgx.ErrNoRows)
		}
		rooms, err = retireRooms(ctx, tx, []string{r.PathValue("id")})
		return err
	})
	if err != nil {
		return err
	}
	a.invalidateRooms(rooms)
	result["live"] = a.live != nil && result["mode"] == "write"
	return respond(w, 200, result)
}

const liveShare = `p.share_token_hash=$1 AND p.deleted_at IS NULL AND p.share_instance_id=` + instanceField

func shareDigest(r *http.Request) string {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || len(token) != 43 {
		return ""
	}
	return sessionDigest(token)
}

func shareError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "分享链接无效或已关闭")
	}
	return err
}

func permittedShare(r *http.Request, mode string, write bool, err error) error {
	if err != nil {
		return shareError(err)
	}
	if write && mode != "write" {
		// Check the exact operation both at preflight and under the page lock.
		if mode == "form" && r.Method == http.MethodPost && r.URL.Path == "/api/share/responses" {
			return nil
		}
		return fail(403, "分享者未开放此操作")
	}
	return nil
}

// For multi-statement operations hold the page lock from authorization through
// commit. The page ID always comes from the grant, never from visitor input.
func shareAccess(ctx context.Context, db DBTX, r *http.Request, write bool) (id string, mode string, err error) {
	lock := " FOR SHARE"
	if write {
		lock = " FOR UPDATE"
	}
	err = db.QueryRow(ctx, "SELECT p.id,p.share_mode FROM pages p WHERE "+liveShare+lock, shareDigest(r)).Scan(&id, &mode)
	if err := permittedShare(r, mode, write, err); err != nil {
		return "", "", err
	}
	return id, mode, nil
}

func (a *App) checkShareWrite(r *http.Request) error {
	digest := shareDigest(r)
	if digest == "" {
		return shareError(pgx.ErrNoRows)
	}
	var mode string
	err := a.db.QueryRow(r.Context(), "SELECT p.share_mode FROM pages p WHERE "+liveShare, digest).Scan(&mode)
	return permittedShare(r, mode, true, err)
}

// Only the current audience of a full edit grant may see its open count.
const guestCommentCount = `CASE WHEN p.share_mode='write' THEN
    (SELECT count(*) FROM page_comments c WHERE c.page_id=p.id AND c.grant_hash=p.share_token_hash AND NOT c.resolved)
    ELSE 0 END`

func (a *App) shareStatus(mode string, version, unresolved int) M {
	status := M{"mode": mode, "version": version, "live": a.live != nil && mode == "write"}
	if unresolved > 0 {
		status["unresolved"] = unresolved
	}
	return status
}

func (a *App) sharedStatus(w http.ResponseWriter, r *http.Request) error {
	var mode string
	var version, unresolved int
	err := a.db.QueryRow(r.Context(), "SELECT p.head_version,p.share_mode,"+guestCommentCount+" FROM pages p WHERE "+liveShare, shareDigest(r)).Scan(&version, &mode, &unresolved)
	if err != nil {
		return shareError(err)
	}
	return respond(w, 200, a.shareStatus(mode, version, unresolved))
}

func (a *App) sharedPage(w http.ResponseWriter, r *http.Request) error {
	var id, title, instance, mode string
	var version, unresolved int
	var doc json.RawMessage
	// Only clients opting into live bootstrap can seed from Yjs instead.
	// Check the grant and decide whether to read the body in the same snapshot.
	liveBootstrap := a.live != nil && r.URL.Query().Get("live") == "1"
	err := a.db.QueryRow(r.Context(), `SELECT p.id,p.title,p.head_version,p.share_instance_id,p.share_mode,
	    CASE WHEN $2 AND p.share_mode='write' THEN NULL ELSE COALESCE(d.pending,v.doc) END,`+guestCommentCount+currentPage+`
	    WHERE `+liveShare, shareDigest(r), liveBootstrap).Scan(&id, &title, &version, &instance, &mode, &doc, &unresolved)
	if err != nil {
		return shareError(err)
	}
	result := a.shareStatus(mode, version, unresolved)
	result["id"], result["title"], result["instanceId"] = id, title, instance
	if doc != nil {
		result["doc"] = doc
	}
	return respond(w, 200, result)
}

func (a *App) sharedAsset(w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	if !validUUID(id) {
		return fail(404, "附件不存在")
	}
	row := a.db.QueryRow(r.Context(), `SELECT a.name,a.mime,a.sha256,a.size FROM pages p
	    JOIN current_page_assets va ON va.page_id=p.id
	    JOIN assets a ON a.id=va.asset_id AND a.owner_id=p.owner_id
	    WHERE `+liveShare+` AND a.id=$2`, shareDigest(r), id)
	return a.serveAsset(w, r, row)
}

func checkSharedAssets(ctx context.Context, tx pgx.Tx, page string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	// Only assets in the current document may be kept. Checking ownership
	// alone would let a visitor bring another page's attachment into scope.
	var count int
	err := tx.QueryRow(ctx, `SELECT count(*) FROM current_page_assets WHERE page_id=$1
	    AND asset_id=ANY($2::text[]::uuid[])`, page, ids).Scan(&count)
	if err != nil {
		return err
	}
	if count != len(ids) {
		return fail(403, "只能使用当前分享页面已有的附件")
	}
	return nil
}
