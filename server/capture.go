package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Called after lockTree. A retry must target the same page and have the
// same input, independent of IDs assigned to new document nodes.
func previousAction(ctx context.Context, tx pgx.Tx, owner, key, hash string) (string, error) {
	var id, old string
	err := tx.QueryRow(ctx, "SELECT page_id,fingerprint FROM page_actions WHERE owner_id=$1 AND request_id=$2", owner, key).Scan(&id, &old)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err == nil && old != hash {
		return "", fail(409, "上次提交的内容不同，请核对目标页")
	}
	return id, err
}

func recordAction(ctx context.Context, tx pgx.Tx, owner, key, hash, id string) error {
	_, err := tx.Exec(ctx, "INSERT INTO page_actions(owner_id,request_id,fingerprint,page_id) VALUES($1,$2,$3,$4)", owner, key, hash, id)
	return err
}

const publiclyAccessible = "COALESCE(p.share_instance_id=" + instanceField + " AND p.share_token_hash IS NOT NULL,false)"

func (a *App) captureTargets(w http.ResponseWriter, r *http.Request) error {
	type target struct {
		ID     string `json:"id"`
		Title  string `json:"title"`
		Date   string `json:"date"`
		Shared bool   `json:"shared"`
	}
	rows, err := a.db.Query(r.Context(), "SELECT p.id,p.title,COALESCE(to_char(p.daily_date,'YYYY-MM-DD'),''),"+publiclyAccessible+
		" FROM pages p WHERE p.owner_id=$1 AND p.deleted_at IS NULL ORDER BY updated_at DESC", ownerID(r))
	if err != nil {
		return err
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[target])
	if err != nil {
		return err
	}
	return respond(w, 200, list)
}

// Append while holding the page lock used by permission changes and saves.
// Normal documents are versioned. A shared or live page is never a target.
func (a *App) capture(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Key, Page, Text, Kind, Instance string }
	if err := decode(r, &input); err != nil {
		return err
	}
	input.Text = strings.TrimSpace(input.Text)
	if !validUUID(input.Key) || !validUUID(input.Page) || !validUUID(input.Instance) || input.Text == "" || strings.ContainsRune(input.Text, 0) || utf8.RuneCountInString(input.Text) > 10000 {
		return fail(400, "请提供有效的目标和 1–10000 字的内容")
	}
	node := editorNode{Type: "paragraph"}
	for i, line := range strings.Split(strings.ReplaceAll(input.Text, "\r\n", "\n"), "\n") {
		if i > 0 {
			node.Content = append(node.Content, editorNode{Type: "hardBreak"})
		}
		if line != "" {
			node.Content = append(node.Content, editorNode{Type: "text", Text: line})
		}
	}
	switch input.Kind {
	case "task":
		node = editorNode{Type: "taskList", Content: []editorNode{{Type: "taskItem", Attrs: M{"checked": false}, Content: []editorNode{node}}}}
	case "link":
		if !(strings.HasPrefix(input.Text, "https://") || strings.HasPrefix(input.Text, "http://")) {
			return fail(400, "请填写 http 或 https 网址")
		}
		node.Content = []editorNode{{Type: "text", Text: input.Text, Marks: []editorMark{{Type: "link", Attrs: M{"href": input.Text}}}}}
	case "text":
	default:
		return fail(400, "记录类型无效")
	}
	ctx, owner := r.Context(), ownerID(r)
	body, _ := json.Marshal(input)
	hash := sessionDigest("capture:" + string(body))
	var title string
	err := a.write(ctx, func(tx pgx.Tx) error {
		if err := lockTree(ctx, tx, owner); err != nil {
			return err
		}
		var version int
		var shared bool
		var instance string
		if err := tx.QueryRow(ctx, `SELECT p.title,p.head_version,`+publiclyAccessible+","+instanceField+` FROM pages p
            WHERE p.id=$1 AND p.owner_id=$2 AND p.deleted_at IS NULL FOR UPDATE`, input.Page, owner).Scan(&title, &version, &shared, &instance); err != nil {
			return pageError(err)
		}
		if instance != input.Instance {
			return fail(409, "站点已恢复，请重新核对目标页")
		}
		if id, err := previousAction(ctx, tx, owner, input.Key, hash); err != nil || id != "" {
			return err
		}
		if shared {
			return fail(409, "目标页已分享，请改选私人页面")
		}
		var raw json.RawMessage
		if err := tx.QueryRow(ctx, "SELECT doc FROM page_versions WHERE page_id=$1 AND version=$2", input.Page, version).Scan(&raw); err != nil {
			return err
		}
		var doc editorNode
		if err := json.Unmarshal(raw, &doc); err != nil {
			return err
		}
		doc.Content = append(doc.Content, node)
		raw, err := json.Marshal(doc)
		if err != nil {
			return err
		}
		if len(raw) > 16<<20 {
			return fail(413, "目标页过大，请改选其他页面")
		}
		inspected, err := inspectDocument(raw, true)
		if err != nil {
			return err
		}
		if err := insertVersion(ctx, tx, owner, input.Page, version+1, inspected, versionRequest{}); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE pages SET head_version=head_version+1,updated_at=now() WHERE id=$1", input.Page); err != nil {
			return err
		}
		return recordAction(ctx, tx, owner, input.Key, hash, input.Page)
	})
	if err != nil {
		return err
	}
	return respond(w, 200, M{"id": input.Page, "title": title})
}
