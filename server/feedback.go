package server

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

func (a *App) registerFeedback(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/pages/{id}/feedback", a.handle(a.feedback(false)))
	mux.HandleFunc("PUT /api/pages/{id}/form", a.handle(a.configureForm))
	mux.HandleFunc("GET /api/pages/{id}/responses", a.handle(a.listResponses))
	mux.HandleFunc("GET /api/pages/{id}/responses/{group}/csv", a.handle(a.exportResponses))
	mux.HandleFunc("POST /api/pages/{id}/comments", a.handle(a.addComment(false)))
	mux.HandleFunc("PATCH /api/pages/{id}/comments/{comment}", a.handle(a.resolveComment))
	mux.HandleFunc("GET /api/share/feedback", public(a.feedback(true)))
	mux.HandleFunc("POST /api/share/comments", public(a.addComment(true)))
	mux.HandleFunc("POST /api/share/responses", public(a.submitForm))
}

// All writes lock the live page before reading the current form or grant.
// A form edit, link rotation, deletion and guest submission thus have a
// definite order. Guest routes never fall back to a logged-in owner's cookie.
func feedbackPage(ctx context.Context, tx pgx.Tx, r *http.Request, guest, write bool) (string, error) {
	if guest {
		id, mode, err := shareAccess(ctx, tx, r, write)
		if err == nil && mode != "write" && mode != "form" {
			return "", fail(403, "仅允许读写的链接可参与讨论和填写")
		}
		return id, err
	}
	id := r.PathValue("id")
	lock := " FOR SHARE"
	if write {
		lock = " FOR UPDATE"
	}
	var ok bool
	err := tx.QueryRow(ctx, "SELECT true FROM pages WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL"+lock, id, ownerID(r)).Scan(&ok)
	return id, pageError(err)
}

type comment struct {
	ID        string    `json:"id"`
	Body      string    `json:"body"`
	Quote     string    `json:"quote"`
	BlockID   string    `json:"blockId,omitempty"`
	Located   bool      `json:"located"`
	Guest     bool      `json:"guest"`
	Resolved  bool      `json:"resolved"`
	Current   bool      `json:"current"`
	CreatedAt time.Time `json:"createdAt"`
}

func beforeID(r *http.Request) (int64, error) {
	if raw := r.URL.Query().Get("before"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n <= 0 {
			return 0, fail(400, "无效的位置")
		}
		return n, nil
	}
	return 1<<63 - 1, nil
}

// Bind an owner's reply to the audience that the owner actually saw.
func discussionGeneration(ctx context.Context, tx pgx.Tx, id string) (string, error) {
	var hash string
	err := tx.QueryRow(ctx, "SELECT COALESCE(share_token_hash,'') FROM pages WHERE id=$1", id).Scan(&hash)
	return sessionDigest("discussion:" + hash), err
}

func (a *App) feedback(guest bool) handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		block := r.URL.Query().Get("block")
		if block != "" && !validUUID(block) {
			return fail(400, "无效的段落")
		}
		before, err := beforeID(r)
		if err != nil {
			return err
		}
		ctx := r.Context()
		var result M
		err = pgx.BeginFunc(ctx, a.db, func(tx pgx.Tx) error {
			id, err := feedbackPage(ctx, tx, r, guest, false)
			if err != nil {
				return err
			}
			var revision string
			var formOnly bool
			var fields []string
			var questions []question
			var version int
			err = tx.QueryRow(ctx, `SELECT COALESCE(f.revision::text,''),COALESCE(f.fields,'{}'),COALESCE(f.questions,'[]'),p.head_version,COALESCE(p.share_mode='form',false)
    FROM pages p LEFT JOIN page_forms f ON f.page_id=p.id WHERE p.id=$1`, id).Scan(&revision, &fields, &questions, &version, &formOnly)
			if err != nil {
				return err
			}
			result = M{"fields": fields, "revision": revision}
			if len(questions) > 0 {
				result["questions"] = questions
			}
			if (guest && formOnly) || r.URL.Query().Get("form") == "1" {
				return nil
			}
			if r.URL.Query().Get("blocks") == "1" {
				// Aggregate before pagination and only within the caller's audience.
				rows, err := tx.Query(ctx, `SELECT c.block_id::text, count(*)
    FROM page_comments c JOIN pages p ON p.id=c.page_id
    JOIN blocks b ON b.page_id=c.page_id AND b.id=c.block_id
    WHERE c.page_id=$1 AND NOT c.resolved AND (NOT $2 OR c.grant_hash=p.share_token_hash)
    GROUP BY c.block_id`, id, guest)
				if err != nil {
					return err
				}
				defer rows.Close()
				counts := make(map[string]int)
				for rows.Next() {
					var key string
					var count int
					if err := rows.Scan(&key, &count); err != nil {
						return err
					}
					counts[key] = count
				}
				result = M{"blocks": counts}
				return rows.Err()
			}
			rows, err := tx.Query(ctx, `SELECT c.id::text,c.body,c.quote,COALESCE(c.block_id::text,''),b.id IS NOT NULL,c.guest,c.resolved,
    COALESCE(c.grant_hash=p.share_token_hash,false),c.created_at
    FROM page_comments c JOIN pages p ON p.id=c.page_id
    LEFT JOIN blocks b ON b.page_id=c.page_id AND b.id=c.block_id
    WHERE c.page_id=$1 AND (NOT $2 OR c.grant_hash=p.share_token_hash) AND c.id<$3
      AND ($4='' OR c.block_id=NULLIF($4,'')::uuid)
    ORDER BY c.id DESC LIMIT 51`, id, guest, before, block)
			if err != nil {
				return err
			}
			comments, err := pgx.CollectRows(rows, pgx.RowToStructByPos[comment])
			if err != nil {
				return err
			}
			result["comments"], result["more"], result["version"] = comments[:min(len(comments), 50)], len(comments) > 50, version
			if !guest {
				result["generation"], err = discussionGeneration(ctx, tx, id)
			}
			return err
		})
		if err != nil {
			return err
		}
		return respond(w, 200, result)
	}
}

func feedbackText(raw string, limit int) bool {
	return utf8.RuneCountInString(raw) <= limit && !strings.ContainsRune(raw, 0)
}

func (a *App) addComment(guest bool) handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		var body struct{ Key, Body, Quote, Generation, BlockID string }
		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		if err := decode(r, &body); err != nil {
			return err
		}
		body.Body = strings.TrimSpace(body.Body)
		body.Quote = strings.TrimSpace(body.Quote)
		if body.BlockID != "" && (!validUUID(body.BlockID) || body.Quote == "") {
			return fail(400, "无效的引用位置")
		}
		if !validUUID(body.Key) || body.Body == "" || !feedbackText(body.Body, 1000) || !feedbackText(body.Quote, 160) {
			return fail(400, "请输入 1 至 1000 字的评论，引用限 160 字")
		}
		ctx := r.Context()
		err := a.write(ctx, func(tx pgx.Tx) error {
			id, err := feedbackPage(ctx, tx, r, guest, true)
			if err != nil {
				return err
			}
			if !guest {
				current, err := discussionGeneration(ctx, tx, id)
				if err != nil {
					return err
				}
				if current != body.Generation {
					return fail(409, "分享链接已更换，请重新打开面板核对讨论对象")
				}
			}
			tag, err := tx.Exec(ctx, `INSERT INTO page_comments(page_id,grant_hash,request_id,guest,body,quote,block_id)
    SELECT id,share_token_hash,$2,$3,$4,$5,NULLIF($6,'')::uuid FROM pages WHERE id=$1 AND share_mode='write'
    AND share_instance_id=`+instanceField+`
    AND ($6='' OR EXISTS (SELECT FROM blocks WHERE page_id=$1 AND id=NULLIF($6,'')::uuid))
    ON CONFLICT(page_id,request_id) DO UPDATE SET request_id=EXCLUDED.request_id
    WHERE page_comments.body=EXCLUDED.body AND page_comments.quote=EXCLUDED.quote
      AND page_comments.block_id IS NOT DISTINCT FROM EXCLUDED.block_id
      AND page_comments.guest=EXCLUDED.guest AND page_comments.grant_hash=EXCLUDED.grant_hash`, id, body.Key, guest, body.Body, body.Quote, body.BlockID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return fail(409, "请确认分享权限与引用段落仍有效，或移除引用后重试")
			}
			return nil
		})
		if err != nil {
			return err
		}
		return respond(w, 200, M{"ok": true})
	}
}

func (a *App) resolveComment(w http.ResponseWriter, r *http.Request) error {
	var body struct{ Resolved *bool }
	if err := decode(r, &body); err != nil {
		return err
	}
	cid, err := strconv.ParseInt(r.PathValue("comment"), 10, 64)
	if err != nil || cid <= 0 || body.Resolved == nil {
		return fail(400, "无效的评论或状态")
	}
	ctx := r.Context()
	err = a.write(ctx, func(tx pgx.Tx) error {
		id, err := feedbackPage(ctx, tx, r, false, true)
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, "UPDATE page_comments SET resolved=$3 WHERE page_id=$1 AND id=$2", id, cid, *body.Resolved)
		if err == nil && tag.RowsAffected() == 0 {
			return fail(404, "评论不存在")
		}
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"ok": true})
}

func (a *App) configureForm(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Fields    []string
		Questions []question
		Revision  string
	}
	if err := decode(r, &body); err != nil {
		return err
	}
	if body.Fields == nil || len(body.Fields) > 12 {
		return fail(400, "最多可设置 12 个问题")
	}
	seen := map[string]bool{}
	for i, v := range body.Fields {
		field := strings.TrimSpace(v)
		if field == "" || !feedbackText(field, 80) || strings.ContainsAny(field, "\r\n") || seen[field] {
			return fail(400, "问题请勿留空或重复，每项限 80 字")
		}
		body.Fields[i] = field
		seen[field] = true
	}
	questions, err := normalizeQuestions(body.Questions, body.Fields)
	if err != nil {
		return err
	}
	ctx := r.Context()
	err = a.write(ctx, func(tx pgx.Tx) error {
		id, err := feedbackPage(ctx, tx, r, false, true)
		if err != nil {
			return err
		}
		var revision string
		err = tx.QueryRow(ctx, "SELECT COALESCE((SELECT revision::text FROM page_forms WHERE page_id=$1),'')", id).Scan(&revision)
		if err != nil {
			return err
		}
		if revision != body.Revision {
			return fail(409, "问题已更新，请重新打开分享面板核对")
		}
		if len(body.Fields) == 0 {
			_, err = tx.Exec(ctx, "DELETE FROM page_forms WHERE page_id=$1", id)
		} else {
			_, err = tx.Exec(ctx, `INSERT INTO page_forms(page_id,fields,questions) VALUES($1,$2,$3)
     ON CONFLICT(page_id) DO UPDATE SET revision=gen_random_uuid(),fields=EXCLUDED.fields,questions=EXCLUDED.questions`, id, body.Fields, questions)
		}
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"ok": true})
}

func (a *App) submitForm(w http.ResponseWriter, r *http.Request) error {
	var body struct {
		Key, Revision string
		Answers       []string
	}
	r.Body = http.MaxBytesReader(w, r.Body, 128<<10)
	if err := decode(r, &body); err != nil {
		return err
	}
	if !validUUID(body.Key) || !validUUID(body.Revision) || len(body.Answers) == 0 || len(body.Answers) > 12 {
		return fail(400, "请检查填写内容")
	}
	for i, s := range body.Answers {
		body.Answers[i] = strings.TrimSpace(s)
		if !feedbackText(s, 1000) {
			return fail(400, "每项最多填写 1000 字")
		}
	}
	ctx := r.Context()
	err := a.write(ctx, func(tx pgx.Tx) error {
		id, err := feedbackPage(ctx, tx, r, true, true)
		if err != nil {
			return err
		}
		// Preserve acknowledgement of an exact retry even after the form changes.
		var retry bool
		err = tx.QueryRow(ctx, "SELECT answers=$3 FROM form_responses WHERE page_id=$1 AND request_id=$2", id, body.Key, body.Answers).Scan(&retry)
		if err == nil {
			if retry {
				return nil
			}
			return fail(409, "该次提交内容已变化，请重新填写")
		}
		if err != pgx.ErrNoRows {
			return err
		}
		var questions []question
		err = tx.QueryRow(ctx, `SELECT questions FROM page_forms WHERE page_id=$1 AND revision=$2 AND cardinality(fields)=$3`, id, body.Revision, len(body.Answers)).Scan(&questions)
		if err == pgx.ErrNoRows {
			return fail(409, "表单已更新或停止收集，请核对后重新填写")
		}
		if err != nil {
			return err
		}
		if err := validateAnswers(questions, body.Answers); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO form_responses(page_id,request_id,fields,answers,questions)
    SELECT page_id,$2,fields,$3,questions FROM page_forms WHERE page_id=$1 AND revision=$4`, id, body.Key, body.Answers, body.Revision)
		return err
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"ok": true})
}

func (a *App) listResponses(w http.ResponseWriter, r *http.Request) error {
	before, err := beforeID(r)
	if err != nil {
		return err
	}
	rows, err := a.db.Query(r.Context(), `SELECT f.id::text,f.fields,f.answers,f.created_at
  FROM form_responses f JOIN pages p ON p.id=f.page_id
  WHERE f.page_id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL AND f.id<$3 ORDER BY f.id DESC LIMIT 26`,
		r.PathValue("id"), ownerID(r), before)
	if err != nil {
		return err
	}
	type answer struct {
		ID        string    `json:"id"`
		Fields    []string  `json:"fields"`
		Answers   []string  `json:"answers"`
		CreatedAt time.Time `json:"createdAt"`
	}
	records, err := pgx.CollectRows(rows, pgx.RowToStructByPos[answer])
	if err != nil {
		return err
	}
	result := M{"responses": records[:min(len(records), 25)], "more": len(records) > 25}
	if r.URL.Query().Get("before") == "" && len(records) > 0 {
		// Pin every group to its latest visible answer, so a concurrent
		// submission cannot change the number of rows in a download.
		groups, err := a.responseGroups(r, records[0].ID)
		if err != nil {
			return err
		}
		result["groups"] = groups
	}
	return respond(w, 200, result)
}
