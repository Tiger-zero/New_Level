package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type outlineItem struct {
	ID    string `json:"id"`
	Level int    `json:"level"`
	Text  string `json:"text"`
}

func pageOutline(doc json.RawMessage) ([]outlineItem, error) {
	// Ignore nested headings and avoid materializing every attribute and
	// mark in long documents when only a top-level outline is requested.
	var root struct {
		Content []struct {
			Type  string
			Attrs struct {
				ID    string
				Level any
			}
			Content []struct {
				Type string
				Text string
			}
		}
	}
	if err := json.Unmarshal(doc, &root); err != nil {
		return nil, err
	}
	items := []outlineItem{}
	for _, n := range root.Content {
		if n.Type != "heading" {
			continue
		}
		var text strings.Builder
		for _, in := range n.Content {
			if in.Type == "hardBreak" {
				text.WriteByte('\n')
			} else {
				text.WriteString(in.Text)
			}
		}
		level, _ := n.Attrs.Level.(float64)
		items = append(items, outlineItem{ID: n.Attrs.ID, Level: int(level), Text: text.String()})
	}
	return items, nil
}

type searchHit struct {
	PageID  string  `json:"pageId"`
	BlockID *string `json:"blockId"`
	Title   string  `json:"title"`
	Text    string  `json:"text"`
}

func searchQuery(term string, scoped bool) (string, string) {
	// The GIN trigram index cannot narrow one- and two-character searches.
	// Use literal matching there, and escape SQL wildcard characters for LIKE.
	trigram := utf8.RuneCountInString(term) >= 3
	pattern := term
	if trigram {
		pattern = "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(term) + "%"
	}
	predicate := func(column string) string {
		if trigram {
			return "lower(" + column + ") LIKE lower($2::text)"
		}
		return "strpos(lower(" + column + "),lower($2::text))>0"
	}
	// Keep the unscoped query's index plan. For a subtree, filter the two
	// sources together *before* applying the workspace-wide result limit.
	prefix, filter := "", ""
	if scoped {
		prefix = `WITH RECURSIVE scope(id) AS (
            SELECT id FROM pages WHERE owner_id=$1 AND id=$4 AND deleted_at IS NULL
            UNION
            SELECT p.id FROM pages p JOIN scope s ON p.parent_id=s.id
            WHERE p.owner_id=$1 AND p.deleted_at IS NULL
        ) `
		filter = " WHERE id IN (SELECT id FROM scope)"
	}
	return prefix + `SELECT id,block_id,title,text FROM (
        SELECT p.id,NULL::uuid AS block_id,p.title,p.title AS text,0 AS priority,0 AS ordinal
        FROM pages p WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND ` + predicate("p.title") + `
        UNION ALL
        SELECT p.id,b.id,p.title,substring(b.body FROM GREATEST(1,strpos(lower(b.body),lower($3::text))-24) FOR 125),1,b.ordinal
        FROM blocks b JOIN pages p ON b.page_id=p.id
        WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND ` + predicate("b.body") + `
    ) hits` + filter + ` ORDER BY priority,title,id,ordinal LIMIT 100`, pattern
}

func (a *App) searchPages(w http.ResponseWriter, r *http.Request) error {
	params := r.URL.Query()
	q := strings.TrimSpace(params.Get("q"))
	scoped := params.Has("root")
	if scoped && !validUUID(params.Get("root")) {
		return fail(400, "无效的搜索起始页")
	}
	if q == "" {
		return respond(w, 200, []searchHit{})
	}
	if utf8.RuneCountInString(q) > 500 || strings.ContainsRune(q, 0) {
		return fail(400, "搜索词无效或过长")
	}
	sql, pattern := searchQuery(q, scoped)
	args := []any{ownerID(r), pattern, q}
	if scoped {
		args = append(args, params.Get("root"))
	}
	rows, err := a.db.Query(r.Context(), sql, args...)
	if err != nil {
		return err
	}
	hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
	if err != nil {
		return err
	}
	return respond(w, 200, hits)
}
