package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

func (a *App) registerSnippets(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/snippets", a.handle(a.snippets))
	mux.HandleFunc("PUT /api/snippets", a.handle(a.snippets))
}

type savedList struct {
	ID    string          `json:"id"`
	Title string          `json:"title"`
	Doc   json.RawMessage `json:"doc"`
}

type listLibrary struct {
	Revision string      `json:"revision"`
	Lists    []savedList `json:"lists"`
}

func (lib listLibrary) validate() error {
	if !validUUID(lib.Revision) || lib.Lists == nil || len(lib.Lists) > 64 {
		return fail(400, "请提供有效的清单版本和最多 64 份清单")
	}
	seen := map[string]bool{}
	for i := range lib.Lists {
		item := &lib.Lists[i]
		item.Title = strings.TrimSpace(item.Title)
		item.ID = strings.ToLower(item.ID)
		if !validUUID(item.ID) || seen[item.ID] || item.Title == "" || utf8.RuneCountInString(item.Title) > 64 || strings.ContainsRune(item.Title, 0) {
			return fail(400, "清单名称应为 1 到 64 个字符，清单 ID 不能重复")
		}
		seen[item.ID] = true
		var root editorNode
		if json.Unmarshal(item.Doc, &root) != nil || len(root.Content) != 1 {
			return fail(400, "请选择一个列表保存")
		}
		switch root.Content[0].Type {
		case "taskList", "bulletList", "orderedList":
		default:
			return fail(400, "只能保存待办、有序或无序列表")
		}
		doc, err := inspectDocument(item.Doc, true)
		if err != nil {
			return err
		}
		// No dangling attachment dependencies after the source page or an
		// old snapshot is purged. Also reject links to /api/assets/...
		if len(doc.assets) > 0 {
			return fail(400, "请移除清单中的图片、附件及附件链接")
		}
		item.Doc = doc.raw
	}
	return nil
}

func (a *App) snippets(w http.ResponseWriter, r *http.Request) error {
	var lib listLibrary
	ctx, owner := r.Context(), ownerID(r)
	if r.Method == http.MethodPut {
		if err := decode(r, &lib); err != nil {
			return err
		}
		if err := lib.validate(); err != nil {
			return err
		}
		raw, err := json.Marshal(lib.Lists)
		if err != nil {
			return err
		}
		if len(raw) > 1<<20 {
			return fail(413, "个人清单库总容量不能超过 1 MiB")
		}
		err = a.write(ctx, func(tx pgx.Tx) error {
			// Revision protects reordering, renames and deletion from stale
			// editors on another device without taking a workspace lock.
			return tx.QueryRow(ctx, `UPDATE users SET list_snippets=$1,snippet_revision=gen_random_uuid()
                WHERE id=$2 AND snippet_revision=$3 RETURNING snippet_revision`, raw, owner, lib.Revision).Scan(&lib.Revision)
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(409, "清单库已更新，请重新打开核对")
		}
		if err != nil {
			return err
		}
	} else if err := a.db.QueryRow(ctx, "SELECT snippet_revision,list_snippets FROM users WHERE id=$1", owner).Scan(&lib.Revision, &lib.Lists); err != nil {
		return err
	}
	return respond(w, 200, lib)
}
