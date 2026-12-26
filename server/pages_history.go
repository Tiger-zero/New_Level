package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type pageWrite struct {
	BaseVersion    int             `json:"baseVersion"`
	BaseInstanceID string          `json:"baseInstanceId"`
	Key            string          `json:"key"`
	Doc            json.RawMessage `json:"doc"`
	Patch          json.RawMessage `json:"patch"`
}

func positiveVersion(raw string) (int, error) {
	n, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || n < 1 {
		return 0, fail(400, "无效的版本号")
	}
	return int(n), nil
}

type versionRequest struct {
	key, hash string
	guest     bool
}

func insertVersion(ctx context.Context, tx pgx.Tx, owner, id string, version int, doc document, request versionRequest) error {
	if err := indexDocument(ctx, tx, id, owner, doc); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO page_versions(page_id,version,doc,request_key,request_hash,guest)
        VALUES($1,$2,$3,NULLIF($4,''),NULLIF($5,''),$6)`, id, version, doc.raw, request.key, request.hash, request.guest); err != nil {
		return err
	}
	return linkVersionAssets(ctx, tx, owner, id, version, doc.assets)
}

func linkVersionAssets(ctx context.Context, tx pgx.Tx, owner, id string, version int, assets []string) error {
	if len(assets) > 0 {
		_, err := tx.Exec(ctx, `INSERT INTO version_assets(page_id,version,asset_id)
            SELECT $1,$2,unnest($3::text[]::uuid[])`, id, version, assets)
		if err != nil {
			return err
		}
		// Typing around an existing picture must not move it up the picker.
		_, err = tx.Exec(ctx, `UPDATE assets SET used_at=now()
            WHERE id=ANY($3::text[]::uuid[]) AND owner_id=$4 AND NOT EXISTS
            (SELECT 1 FROM version_assets WHERE page_id=$1 AND version=$2 AND asset_id=assets.id)`,
			id, version-1, assets, owner)
		return err
	}
	return nil
}

func (a *App) savePage(w http.ResponseWriter, r *http.Request) error {
	return a.writePage(w, r, false)
}

func (a *App) saveSharedPage(w http.ResponseWriter, r *http.Request) error {
	return a.writePage(w, r, true)
}

func (a *App) writePage(w http.ResponseWriter, r *http.Request, guest bool) error {
	var body pageWrite
	if err := decode(r, &body); err != nil {
		return err
	}
	if body.BaseVersion < 1 || body.BaseVersion >= 1<<31-1 || body.Key == "" || utf8.RuneCountInString(body.Key) > 128 || strings.ContainsRune(body.Key, 0) {
		return fail(400, "缺少基线版本或有效的请求键")
	}
	restore := 0
	if raw := r.PathValue("version"); !guest && raw != "" {
		version, err := positiveVersion(raw)
		if err != nil {
			return err
		}
		restore = version
		body.Doc = nil
	}
	// Hash the request before materializing server-assigned block IDs. A
	// retried restore also consumes its own key, even after the source expires.
	identity := []any{body.BaseVersion, restore, body.Doc}
	if body.Patch != nil {
		if guest || restore > 0 || body.Doc != nil {
			return fail(400, "仅普通页面可单独提交块修改")
		}
		// Preserve the original hash format for full saves and restores.
		identity = append(identity, body.Patch)
	}
	input, err := json.Marshal(identity)
	if err != nil {
		return fail(400, "无效的保存请求")
	}
	digest := sha256.Sum256(input)
	hash := hex.EncodeToString(digest[:])
	ctx := r.Context()
	if guest {
		// A visitor's retry key cannot collide with an owner's or an earlier
		// share's key. The raw bearer token never appears in the version log.
		body.Key = "guest:" + sessionDigest(shareDigest(r)+":"+body.Key)
	}
	status := http.StatusOK
	var reply M
	var rooms []string
	err = a.write(ctx, func(tx pgx.Tx) error {
		var head int
		var instance, owner string
		editable := guest
		id := r.PathValue("id")
		if guest {
			var err error
			id, _, err = shareAccess(ctx, tx, r, true)
			if err != nil {
				return err
			}
			err = tx.QueryRow(ctx, `SELECT head_version,owner_id,share_instance_id FROM pages WHERE id=$1`, id).Scan(&head, &owner, &instance)
			if err != nil {
				return err
			}
		} else {
			owner = ownerID(r)
			err := tx.QueryRow(ctx, `SELECT head_version,`+instanceField+","+editableShare+` FROM pages p
                WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE`, id, owner).Scan(&head, &instance, &editable)
			if err != nil {
				return pageError(err)
			}
		}
		live := a.live != nil && editable
		conflict := func(message string) error {
			var current json.RawMessage
			if err := tx.QueryRow(ctx, "SELECT COALESCE(d.pending,v.doc)"+currentPage+"WHERE p.id=$1", id).Scan(&current); err != nil {
				return err
			}
			status = http.StatusConflict
			reply = M{"message": message, "version": head, "instanceId": instance, "doc": current, "live": live}
			return nil
		}
		if live && restore == 0 {
			return conflict("此页面已开启实时协作，请保留本地草稿并刷新页面")
		}
		// A restored database may reuse both version and request key. Check
		// the installation first so an old draft can never be acknowledged.
		if instance != body.BaseInstanceID {
			return conflict("无法确认草稿所属的站点，请重新加载并核对正文。")
		}
		var version int
		var previousHash string
		var pruned bool
		err = tx.QueryRow(ctx, `SELECT version,request_hash,false FROM page_versions WHERE page_id=$1 AND request_key=$2
            UNION ALL SELECT version,request_hash,true FROM pruned_requests WHERE page_id=$1 AND request_key=$2`, id, body.Key).Scan(&version, &previousHash, &pruned)
		if err == nil {
			if previousHash != hash {
				return fail(400, "请求键已用于其他内容")
			}
			if pruned {
				return conflict(fmt.Sprintf("已提交的 v%d 已被清理，请核对服务器最新版本", version))
			}
			reply = M{"version": version, "headVersion": head}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if head != body.BaseVersion {
			return conflict("服务器已有新版本")
		}
		raw := body.Doc
		if restore > 0 {
			err = tx.QueryRow(ctx, "SELECT doc FROM page_versions WHERE page_id=$1 AND version=$2", id, restore).Scan(&raw)
			if err != nil {
				return versionError(err)
			}
			// Keep any uncheckpointed edits in history and rotate the room
			// atomically with the restore. A request replay took the earlier
			// idempotent path and must not close a subsequently opened room.
			rooms, err = retireRooms(ctx, tx, []string{id})
			if err != nil {
				return err
			}
			if len(rooms) > 0 {
				if err = tx.QueryRow(ctx, "SELECT head_version FROM pages WHERE id=$1", id).Scan(&head); err != nil {
					return err
				}
			}
		}
		var doc document
		if body.Patch != nil {
			doc, err = inspectPatch(ctx, tx, id, head, body.Patch)
		} else {
			doc, err = inspectWrite(raw, true, guest)
			doc.historical = restore > 0
		}
		if err != nil {
			return err
		}
		if guest {
			if err := checkSharedAssets(ctx, tx, id, doc.assets); err != nil {
				return err
			}
		}
		if err := insertVersion(ctx, tx, owner, id, head+1, doc, versionRequest{key: body.Key, hash: hash, guest: guest}); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE pages SET head_version=$2,updated_at=now() WHERE id=$1", id, head+1); err != nil {
			return err
		}
		reply = M{"version": head + 1}
		return nil
	})
	if err != nil {
		return err
	}
	a.invalidateRooms(rooms)
	return respond(w, status, reply)
}

func versionError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "历史版本不存在")
	}
	return err
}

type versionSummary struct {
	Version   int       `json:"version"`
	CreatedAt time.Time `json:"createdAt"`
	Pinned    bool      `json:"pinned"`
	Guest     bool      `json:"guest"`
}

const versionsForPage = ` FROM page_versions v JOIN pages p ON p.id=v.page_id
        WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL`

func (a *App) listHistory(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	var cursor, limit *int
	if q.Has("before") {
		n, err := positiveVersion(q.Get("before"))
		if err != nil {
			return err
		}
		cursor = &n
		size := 50
		limit = &size
	}
	if q.Has("limit") {
		n, err := positiveVersion(q.Get("limit"))
		if err != nil {
			return err
		}
		if n > 200 {
			return fail(400, "每次最多读取 200 个版本")
		}
		limit = &n
	}
	rows, err := a.db.Query(r.Context(), `SELECT v.version,v.created_at,v.pinned,v.guest`+versionsForPage+`
        AND ($3::int IS NULL OR v.version < $3)
        ORDER BY v.version DESC LIMIT $4`, r.PathValue("id"), ownerID(r), cursor, limit)
	if err != nil {
		return err
	}
	versions, err := pgx.CollectRows(rows, pgx.RowToStructByPos[versionSummary])
	if err != nil {
		return err
	}
	return respond(w, 200, versions)
}

func (a *App) getVersion(w http.ResponseWriter, r *http.Request) error {
	v, err := positiveVersion(r.PathValue("version"))
	if err != nil {
		return err
	}
	var data struct {
		versionSummary
		Doc json.RawMessage `json:"doc"`
	}
	err = a.db.QueryRow(r.Context(), `SELECT v.version,v.created_at,v.pinned,v.guest,v.doc`+versionsForPage+` AND v.version=$3`, r.PathValue("id"), ownerID(r), v).
		Scan(&data.Version, &data.CreatedAt, &data.Pinned, &data.Guest, &data.Doc)
	if err != nil {
		return versionError(err)
	}
	return respond(w, 200, data)
}

func (a *App) pinVersion(w http.ResponseWriter, r *http.Request) error {
	v, err := positiveVersion(r.PathValue("version"))
	if err != nil {
		return err
	}
	var body struct {
		Pinned *bool `json:"pinned"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	if body.Pinned == nil {
		return fail(400, "请指定是否保护此版本")
	}
	ctx, id := r.Context(), r.PathValue("id")
	err = a.write(ctx, func(tx pgx.Tx) error {
		row, err := tx.Exec(ctx, "SELECT id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL FOR UPDATE", id, ownerID(r))
		if err != nil {
			return err
		}
		if row.RowsAffected() == 0 {
			return fail(404, "页面不存在")
		}
		tag, err := tx.Exec(ctx, "UPDATE page_versions SET pinned=$3 WHERE page_id=$1 AND version=$2", id, v, *body.Pinned)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return fail(404, "历史版本不存在")
		}
		return nil
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"version": v, "pinned": *body.Pinned})
}
