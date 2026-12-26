package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (a *App) registerPages(mux *http.ServeMux) {
	a.registerSnippets(mux)
	mux.HandleFunc("POST /api/export/tree", a.handle(a.exportTreeHandler()))
	mux.HandleFunc("GET /api/capture", a.handle(a.captureTargets))
	mux.HandleFunc("POST /api/capture", a.handle(a.capture))
	mux.HandleFunc("GET /api/pages", a.handle(a.listPages))
	mux.HandleFunc("POST /api/pages", a.handle(a.createPage))
	mux.HandleFunc("POST /api/pages/today", a.handle(a.todayPage))
	mux.HandleFunc("GET /api/daily-settings", a.handle(a.dailySettings))
	mux.HandleFunc("PUT /api/daily-settings", a.handle(a.dailySettings))
	a.registerTasks(mux)
	mux.HandleFunc("GET /api/pages/{id}", a.handle(a.getPage))
	mux.HandleFunc("PATCH /api/pages/{id}", a.handle(a.updatePage))
	mux.HandleFunc("DELETE /api/pages/{id}", a.handle(a.deletePage))
	mux.HandleFunc("GET /api/pages/{id}/restore", a.handle(a.planRecovery))
	mux.HandleFunc("POST /api/pages/{id}/restore", a.handle(a.restorePage))
	mux.HandleFunc("PUT /api/pages/{id}/content", a.handle(a.savePage))
	mux.HandleFunc("GET /api/pages/{id}/history", a.handle(a.listHistory))
	mux.HandleFunc("GET /api/pages/{id}/history/{version}", a.handle(a.getVersion))
	mux.HandleFunc("PATCH /api/pages/{id}/history/{version}", a.handle(a.pinVersion))
	mux.HandleFunc("POST /api/pages/{id}/history/{version}/restore", a.handle(a.savePage))
	mux.HandleFunc("GET /api/search", a.handle(a.searchPages))
	mux.HandleFunc("GET /api/pages/{id}/blocks/{block}/excerpt", a.handle(a.excerpt))
	mux.HandleFunc("GET /api/pages/{id}/backlinks", a.handle(a.backlinks))
	mux.HandleFunc("GET /api/pages/{id}/graph", a.handle(a.pageGraph))
}

const pageFields = "p.id,p.title,p.parent_id,p.deleted_at,p.position,p.head_version"
const instanceField = "(SELECT instance_id FROM backup_settings)"
const defaultDoc = `{"type":"doc","content":[{"type":"paragraph"}]}`

type pageMeta struct {
	ID        string     `json:"id"`
	Title     string     `json:"title"`
	ParentID  *string    `json:"parentId"`
	DeletedAt *time.Time `json:"deletedAt"`
	Position  int64      `json:"position"`
	Version   int        `json:"version"`
}
type pageSnapshot struct {
	pageMeta
	InstanceID string          `json:"instanceId"`
	Doc        json.RawMessage `json:"doc"`
	Outline    []outlineItem   `json:"outline"`
	Live       bool            `json:"live"`
}

func (a *App) listPages(w http.ResponseWriter, r *http.Request) error {
	type listedPage struct {
		pageMeta
		CreatedAt *time.Time `json:"createdAt"`
	}
	rows, err := a.db.Query(r.Context(), "SELECT "+pageFields+",p.created_at FROM pages p WHERE owner_id=$1 ORDER BY p.position,p.id", ownerID(r))
	if err != nil {
		return err
	}
	pages, err := pgx.CollectRows(rows, pgx.RowToStructByPos[listedPage])
	if err != nil {
		return err
	}
	return respond(w, 200, pages)
}

func (a *App) getPage(w http.ResponseWriter, r *http.Request) error {
	var page pageSnapshot
	privateOnly := ""
	if r.URL.Query().Has("private") {
		privateOnly = " AND NOT " + publiclyAccessible
	}
	err := a.db.QueryRow(r.Context(), `SELECT `+pageFields+","+instanceField+`,COALESCE(d.pending,v.doc),`+editableShare+currentPage+`
        WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL`+privateOnly, r.PathValue("id"), ownerID(r)).
		Scan(&page.ID, &page.Title, &page.ParentID, &page.DeletedAt, &page.Position, &page.Version, &page.InstanceID, &page.Doc, &page.Live)
	if err != nil {
		return pageError(err)
	}
	page.Live = page.Live && a.live != nil
	page.Outline, err = pageOutline(page.Doc)
	if err != nil {
		return err
	}
	return respond(w, 200, page)
}

func pageError(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "页面不存在")
	}
	return err
}

func pageTitle(title string) (string, error) {
	title = strings.TrimSpace(title)
	if title == "" || utf8.RuneCountInString(title) > 300 || strings.ContainsRune(title, 0) {
		return "", fail(400, "页名应为 1 到 300 个字符")
	}
	return title, nil
}

// Serialize all tree operations per owner so concurrent A→B and B→A moves
// cannot introduce a cycle. Retention takes locks in the same order.
func lockTree(ctx context.Context, tx pgx.Tx, owner string) error {
	_, err := tx.Exec(ctx, "SELECT id FROM users WHERE id=$1 FOR UPDATE", owner)
	return err
}

func checkParent(ctx context.Context, tx pgx.Tx, owner, moving string, parent *string) error {
	if parent == nil {
		return nil
	}
	if !validUUID(*parent) {
		return fail(400, "父页面不可用")
	}
	*parent = strings.ToLower(*parent)
	var exists, cycle bool
	err := tx.QueryRow(ctx, `WITH RECURSIVE chain AS (
        SELECT id,parent_id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
        UNION SELECT p.id,p.parent_id FROM pages p JOIN chain c ON p.id=c.parent_id WHERE p.owner_id=$2
    ) SELECT EXISTS(SELECT FROM chain), EXISTS(SELECT FROM chain WHERE id::text=$3)`, *parent, owner, moving).Scan(&exists, &cycle)
	if err != nil {
		return err
	}
	if !exists {
		return fail(400, "父页面不可用")
	}
	if cycle {
		return fail(400, "不能移入自身或子页面")
	}
	return nil
}

func nextPosition(ctx context.Context, tx pgx.Tx, owner string, parent *string) (int64, error) {
	var pos int64
	err := tx.QueryRow(ctx, `SELECT COALESCE(max(position),0)+1 FROM pages
        WHERE owner_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid`, owner, parent).Scan(&pos)
	return pos, err
}

func (a *App) createPage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Key      string          `json:"key"`
		Title    string          `json:"title"`
		ParentID *string         `json:"parentId"`
		Doc      json.RawMessage `json:"doc"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	name, err := pageTitle(body.Title)
	if err != nil {
		return err
	}
	if body.Doc == nil {
		body.Doc = json.RawMessage(defaultDoc)
	}
	return a.createPageFromDoc(w, r, pageMeta{Title: name, ParentID: body.ParentID}, nil, body.Doc, body.Key)
}

func (a *App) todayPage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Date string          `json:"date"`
		Doc  json.RawMessage `json:"doc"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	day, err := time.Parse(time.DateOnly, body.Date)
	if err != nil || day.Year() == 0 {
		return fail(400, "请提供 YYYY-MM-DD 格式的有效日期")
	}
	return a.createPageFromDoc(w, r, pageMeta{Title: body.Date}, &day, body.Doc, "")
}

func (a *App) createPageFromDoc(w http.ResponseWriter, r *http.Request, page pageMeta, day *time.Time, raw json.RawMessage, key string) error {
	if key != "" && !validUUID(key) {
		return fail(400, "创建请求键无效")
	}
	var fingerprint string
	if key != "" {
		payload, _ := json.Marshal([]any{page.Title, page.ParentID, raw})
		fingerprint = sessionDigest("create:" + string(payload))
	}
	doc, err := inspectDocument(raw, true)
	if err != nil {
		return err
	}
	ctx, owner := r.Context(), ownerID(r)
	var instance string
	status := http.StatusCreated
	err = a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		if key != "" {
			id, err := previousAction(ctx, tx, owner, key, fingerprint)
			if err != nil {
				return err
			}
			if id != "" {
				page.ID = id
				status = http.StatusOK
				return pageError(tx.QueryRow(ctx, "SELECT head_version,"+instanceField+" FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL", id, owner).Scan(&page.Version, &instance))
			}
		}
		// Look up the date under the same owner lock used by deletes and restores.
		if day != nil {
			err := tx.QueryRow(ctx, "SELECT "+pageFields+" FROM pages p WHERE owner_id=$1 AND daily_date=$2", owner, day).
				Scan(&page.ID, &page.Title, &page.ParentID, &page.DeletedAt, &page.Position, &page.Version)
			if err == nil {
				if page.DeletedAt != nil {
					return fail(409, "今日速记已在回收站，请先恢复")
				}
				status = http.StatusOK
				return nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			page.ParentID, doc, err = dailyDefaults(ctx, tx, owner, doc)
			if err != nil {
				return err
			}
		}
		if err := checkParent(ctx, tx, owner, "", page.ParentID); err != nil {
			return err
		}
		pos, err := nextPosition(ctx, tx, owner, page.ParentID)
		if err != nil {
			return err
		}
		page.Position = pos
		err = tx.QueryRow(ctx, `INSERT INTO pages(owner_id,parent_id,position,title,daily_date)
            VALUES($1,$2,$3,$4,$5) RETURNING id,head_version,`+instanceField, owner, page.ParentID, pos, page.Title, day).
			Scan(&page.ID, &page.Version, &instance)
		if err != nil {
			return err
		}
		if err := insertVersion(ctx, tx, owner, page.ID, page.Version, doc, versionRequest{}); err != nil {
			return err
		}
		if key != "" {
			return recordAction(ctx, tx, owner, key, fingerprint, page.ID)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if day != nil {
		return respond(w, status, page)
	}
	return respond(w, status, M{"id": page.ID, "instanceId": instance, "version": page.Version})
}

func reorderPage(ctx context.Context, tx pgx.Tx, owner, id string, parent *string, target int64) (int64, error) {
	rows, err := tx.Query(ctx, `SELECT id FROM pages WHERE id<>$1 AND owner_id=$2
        AND parent_id IS NOT DISTINCT FROM $3::uuid AND deleted_at IS NULL ORDER BY position,id`, id, owner, parent)
	if err != nil {
		return 0, err
	}
	siblings, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0, err
	}
	idx := min(int64(len(siblings)), target)
	siblings = slices.Insert(siblings, int(idx), id)
	_, err = tx.Exec(ctx, `UPDATE pages p SET position=s.ord FROM unnest($1::text[]::uuid[]) WITH ORDINALITY s(id,ord)
        WHERE s.id=p.id AND p.position<>s.ord`, siblings)
	return idx + 1, err
}

func (a *App) updatePage(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Title    json.RawMessage `json:"title"`
		ParentID json.RawMessage `json:"parentId"`
		Position json.RawMessage `json:"position"`
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	ctx, owner, id := r.Context(), ownerID(r), r.PathValue("id")
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		var title string
		var parent *string
		var pos int64
		err := tx.QueryRow(ctx, "SELECT title,parent_id,position FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL", id, owner).Scan(&title, &parent, &pos)
		if err != nil {
			return pageError(err)
		}
		if body.Title != nil {
			var newTitle string
			if json.Unmarshal(body.Title, &newTitle) != nil {
				return fail(400, "页名格式无效")
			}
			title, err = pageTitle(newTitle)
			if err != nil {
				return err
			}
		}
		if body.ParentID != nil {
			// Absent = leave the page in place. Explicit null = move to root.
			var next *string
			if json.Unmarshal(body.ParentID, &next) != nil {
				return fail(400, "父页面不可用")
			}
			if err := checkParent(ctx, tx, owner, id, next); err != nil {
				return err
			}
			if (next == nil) != (parent == nil) || (next != nil && *next != *parent) {
				parent = next
				pos, err = nextPosition(ctx, tx, owner, parent)
				if err != nil {
					return err
				}
			}
		}
		if body.Position != nil {
			var target *int64
			if json.Unmarshal(body.Position, &target) != nil || target == nil || *target < 0 || *target > 1<<53-1 {
				return fail(400, "无效排序位置")
			}
			pos, err = reorderPage(ctx, tx, owner, id, parent, *target)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, "UPDATE pages SET title=$1,parent_id=$2,position=$3,updated_at=now() WHERE id=$4", title, parent, pos, id)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"id": id})
}

func (a *App) deletePage(w http.ResponseWriter, r *http.Request) error {
	ctx, owner, id := r.Context(), ownerID(r), r.PathValue("id")
	var deleted []string
	var rooms []string
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `WITH RECURSIVE tree AS (
            SELECT id FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL
            UNION ALL SELECT p.id FROM pages p JOIN tree ON p.parent_id=tree.id WHERE p.owner_id=$2 AND p.deleted_at IS NULL
        ) UPDATE pages SET deleted_at=now(),delete_batch=$3,
            share_token_hash=NULL,share_mode=NULL,share_instance_id=NULL WHERE id IN (SELECT id FROM tree) RETURNING id`, id, owner, uuid.NewString())
		if err != nil {
			return err
		}
		deleted, err = pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		if len(deleted) == 0 {
			return fail(404, "页面不存在")
		}
		rooms, err = retireRooms(ctx, tx, deleted)
		return err
	})
	if err != nil {
		return err
	}
	a.invalidateRooms(rooms)
	return respond(w, 200, M{"deleted": len(deleted)})
}

func (a *App) restorePage(w http.ResponseWriter, r *http.Request) error {
	ctx, owner, id := r.Context(), ownerID(r), r.PathValue("id")
	var restored []string
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		var parent *string
		var batch string
		if token := r.URL.Query().Get("scope"); token != "" {
			scope, err := recoveryScope(ctx, tx, owner, id)
			if err != nil {
				return err
			}
			if scope.Token != token {
				return fail(409, "目录已变化，请重新核对恢复范围")
			}
		}
		var orphan bool
		err := tx.QueryRow(ctx, `SELECT p.parent_id,p.delete_batch,p.parent_id IS NOT NULL AND NOT EXISTS(
            SELECT FROM pages live WHERE live.id=p.parent_id AND live.owner_id=$2 AND live.deleted_at IS NULL)
            FROM pages p WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NOT NULL`, id, owner).Scan(&parent, &batch, &orphan)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(404, "回收站中没有此页")
		}
		if err != nil {
			return err
		}
		if orphan {
			parent = nil
			pos, err := nextPosition(ctx, tx, owner, nil)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "UPDATE pages SET parent_id=NULL,position=$2 WHERE id=$1", id, pos); err != nil {
				return err
			}
		}
		rows, err := tx.Query(ctx, `WITH RECURSIVE tree AS (SELECT id FROM pages WHERE id=$1
            UNION ALL SELECT p.id FROM pages p JOIN tree ON p.parent_id=tree.id WHERE p.delete_batch=$2 AND p.owner_id=$3)
            UPDATE pages SET deleted_at=NULL,delete_batch=NULL WHERE id IN (SELECT id FROM tree) RETURNING id`, id, batch, owner)
		if err != nil {
			return err
		}
		restored, err = pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		// Restore the root into its former slot. Shift collisions to the right,
		// while preserving gaps for unrelated pages still in the trash.
		_, err = tx.Exec(ctx, `WITH ranked AS (
             SELECT id,parent_id,position,
                row_number() OVER (PARTITION BY parent_id ORDER BY position,(id=$1) DESC,id) AS ord
             FROM pages WHERE owner_id=$2 AND deleted_at IS NULL
                AND (parent_id IS NOT DISTINCT FROM $3::uuid OR parent_id=ANY($4::text[]::uuid[]))
            ), repaired AS (
             SELECT id,ord + max(position-ord) OVER (PARTITION BY parent_id ORDER BY ord) AS pos FROM ranked
            ) UPDATE pages p SET position=r.pos FROM repaired r WHERE p.id=r.id AND p.position<>r.pos`, id, owner, parent, restored)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"id": id, "restored": len(restored)})
}
