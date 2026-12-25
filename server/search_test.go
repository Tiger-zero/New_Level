package server

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type searchPlanNode struct {
	Type     string           `json:"Node Type"`
	Index    string           `json:"Index Name"`
	Table    string           `json:"Relation Name"`
	Hit      int              `json:"Shared Hit Blocks"`
	Read     int              `json:"Shared Read Blocks"`
	Children []searchPlanNode `json:"Plans"`
}

func TestSearchSubtree(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	paragraph := M{"type": "paragraph", "content": []M{{"type": "text", "text": "abc"}}}
	noisy := make([]M, 101)
	for i := range noisy {
		noisy[i] = paragraph
	}
	c.call(t, "POST", "pages", M{"title": "A", "doc": M{"type": "doc", "content": noisy}}, 201)
	root := c.create(t, "abc", nil)
	child := c.create(t, "abc", root)
	leaf := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{
		"title": "Z", "parentId": child, "doc": M{"type": "doc", "content": []M{paragraph}},
	}, 201))
	const search = "search?q=abc"
	all := parsePageResult[[]searchHit](t, c.call(t, "GET", search, nil, 200))
	if len(all) != 100 || slices.ContainsFunc(all, func(h searchHit) bool { return h.PageID == leaf.ID }) {
		t.Fatal("expected grandchild to fall outside the workspace cap")
	}
	path := search + "&root=" + root
	hits := parsePageResult[[]searchHit](t, c.call(t, "GET", path, nil, 200))
	if len(hits) != 3 || hits[2].PageID != leaf.ID || hits[2].BlockID == nil {
		t.Fatal("expected root, child and grandchild body", hits)
	}
	other.create(t, "abc", nil)
	if got := parsePageResult[[]searchHit](t, other.call(t, "GET", path, nil, 200)); len(got) != 0 {
		t.Fatal("another owner's page cannot be the search root", got)
	}
	c.call(t, "GET", search+"&root=invalid", nil, 400)
	c.call(t, "DELETE", "pages/"+child, nil, 200)
	if got := parsePageResult[[]searchHit](t, c.call(t, "GET", path, nil, 200)); len(got) != 1 || got[0].PageID != root {
		t.Fatal("trash in results", got)
	}
}

func (p searchPlanNode) steps() []string {
	name := p.Index
	if name == "" {
		name = p.Table
	}
	rows := []string{strings.TrimSpace(p.Type + " " + name)}
	for _, child := range p.Children {
		rows = append(rows, child.steps()...)
	}
	return rows
}

// Run explicitly: the 30,000-block fixture is intended to measure the live
// PostgreSQL plan, not to impose timing thresholds on a shared CI runner.
func TestSearchPlan(t *testing.T) {
	if os.Getenv("RUN_SEARCH_PLAN") != "1" {
		t.Skip("set RUN_SEARCH_PLAN=1 for the 30,000-block measurement")
	}
	a := testApp(t)
	ctx := t.Context()
	owner := uuid.NewString()
	err := a.write(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO users(id,username,password_hash) VALUES($1,'检索测试','test')", owner); err != nil {
			return err
		}
		for i := range 150 {
			content := make([]editorNode, 200)
			for j := range content {
				marker := "风管组件"
				if i%10 == 0 && j == 30 {
					marker = "电控盒安装"
				}
				line := fmt.Sprintf("第%d册第%d项。核对物料清单，记录本次工程的装配结果与照片编号。%s。", i, j, marker)
				content[j] = editorNode{Type: "paragraph", Attrs: M{"id": uuid.NewString()}, Content: []editorNode{{Type: "text", Text: line}}}
			}
			data, err := json.Marshal(editorNode{Type: "doc", Content: content})
			if err != nil {
				return err
			}
			doc, err := inspectDocument(data, false)
			if err != nil {
				return err
			}
			id := uuid.NewString()
			_, err = tx.Exec(ctx, "INSERT INTO pages(id,title,owner_id,position) VALUES($1,$2,$3,$4)", id, fmt.Sprintf("参考册%d", i), owner, i)
			if err != nil {
				return err
			}
			if err := insertVersion(ctx, tx, owner, id, 1, doc, versionRequest{}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = a.db.Exec(ctx, "VACUUM ANALYZE pages,blocks"); err != nil {
		t.Fatal(err)
	}
	tx, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	var version, locale string
	if err := tx.QueryRow(ctx, "SELECT current_setting('server_version'),datctype FROM pg_database WHERE datname=current_database()").Scan(&version, &locale); err != nil {
		t.Fatal(err)
	}
	t.Logf("PostgreSQL %s locale=%s documents=150 blocks=30000", version, locale)
	measure := func(profile, term string) {
		t.Helper()
		sql, pattern := searchQuery(term, false, false, "")
		var report []struct {
			Execution float64        `json:"Execution Time"`
			Plan      searchPlanNode `json:"Plan"`
		}
		var samples []float64
		for i := range 8 {
			err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, owner, pattern, term).Scan(&report)
			if err != nil {
				t.Fatal(err)
			}
			if i != 0 {
				samples = append(samples, report[0].Execution)
			}
		}
		rows, err := tx.Query(ctx, sql, owner, pattern, term)
		if err != nil {
			t.Fatal(err)
		}
		hits, err := pgx.CollectRows(rows, pgx.RowToStructByPos[searchHit])
		if err != nil {
			t.Fatal(err)
		}
		if len(hits) != 15 {
			t.Fatalf("%s %q: %d hits", profile, term, len(hits))
		}
		slices.Sort(samples)
		plan := report[0].Plan
		t.Logf("%s %s hits=%d median=%.3fms p95=%.3fms shared buffers hit=%d read=%d plan=%v",
			profile, term, len(hits), samples[3], samples[6], plan.Hit, plan.Read, plan.steps())
	}
	for _, term := range []string{"盒", "电控", "电控盒"} {
		measure("with-trgm", term)
	}
	// All DDL here is rolled back, exclusively in a new database created by testApp.
	if _, err = tx.Exec(ctx, "DROP INDEX blocks_search,pages_search"); err != nil {
		t.Fatal(err)
	}
	measure("without-trgm", "电控盒")
}

func TestSearchByCreation(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	root := c.create(t, "data", nil)
	child := c.create(t, "data", root)
	missing := c.create(t, "data", root)
	if _, err := a.db.Exec(t.Context(), `UPDATE pages SET created_at=CASE WHEN id=$1 THEN '2020-02-29'::date END WHERE id IN ($1,$2)`, child, missing); err != nil {
		t.Fatal(err)
	}
	const base = "search?q=data&from=2020-02-29T00:00:00Z&until=2020-03-01T00:00:00Z"
	for _, suffix := range []string{"", "&root=" + root} {
		if got := parsePageResult[[]searchHit](t, c.call(t, "GET", base+suffix, nil, 200)); len(got) != 0 {
			t.Fatal(got)
		}
		if got := parsePageResult[[]searchHit](t, c.call(t, "GET", base+suffix+"&dateField=created", nil, 200)); len(got) != 1 || got[0].PageID != child {
			t.Fatal(got)
		}
	}
	c.call(t, "GET", base+"&dateField=other", nil, 400)
	c.call(t, "GET", "pages", nil, 200)
}
