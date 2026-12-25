package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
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

func (a *App) loadOutline(ctx context.Context, page *pageSnapshot, created time.Time) error {
	cacheKey := "outline:v1:" + page.ID + ":" + strconv.Itoa(page.Version)
	// After a restore a page may have the same ID and head version but a
	// different body. Never reuse derived state from the earlier installation.
	tag := page.InstanceID + "/" + created.UTC().Format(time.RFC3339Nano)
	type cachedOutline struct {
		Tag     string
		Outline []outlineItem
	}
	cacheable := false
	if a.redis != nil {
		read, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
		data, err := a.redis.Get(read, cacheKey).Bytes()
		cancel()
		// On a network error avoid a second timeout on the write path.
		cacheable = err == nil || err == redis.Nil
		if err == nil {
			var cached cachedOutline
			if json.Unmarshal(data, &cached) == nil && cached.Tag == tag && cached.Outline != nil {
				page.Outline = cached.Outline
				return nil
			}
		}
	}
	items, err := pageOutline(page.Doc)
	if err != nil {
		return err
	}
	page.Outline = items
	if cacheable {
		data, err := json.Marshal(cachedOutline{Tag: tag, Outline: items})
		if err == nil {
			write, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			defer cancel()
			_ = a.redis.Set(write, cacheKey, data, 10*time.Minute).Err()
		}
	}
	return nil
}

type searchHit struct {
	PageID  string  `json:"pageId"`
	BlockID *string `json:"blockId"`
	Title   string  `json:"title"`
	Text    string  `json:"text"`
}

func searchQuery(term string) (string, string) {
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
	return `SELECT id,block_id,title,text FROM (
        SELECT p.id,NULL::uuid AS block_id,p.title,p.title AS text,0 AS priority,0 AS ordinal
        FROM pages p WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND ` + predicate("p.title") + `
        UNION ALL
        SELECT p.id,b.id,p.title,substring(b.body FROM GREATEST(1,strpos(lower(b.body),lower($3::text))-24) FOR 125),1,b.ordinal
        FROM blocks b JOIN pages p ON b.page_id=p.id
        WHERE p.owner_id=$1 AND p.deleted_at IS NULL AND ` + predicate("b.body") + `
    ) hits ORDER BY priority,title,id,ordinal LIMIT 100`, pattern
}

func (a *App) searchPages(w http.ResponseWriter, r *http.Request) error {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		return respond(w, 200, []searchHit{})
	}
	if utf8.RuneCountInString(q) > 500 || strings.ContainsRune(q, 0) {
		return fail(400, "搜索词无效或过长")
	}
	sql, pattern := searchQuery(q)
	rows, err := a.db.Query(r.Context(), sql, ownerID(r), pattern, q)
	if err != nil {
		return err
	}
	hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
	if err != nil {
		return err
	}
	return respond(w, 200, hits)
}
