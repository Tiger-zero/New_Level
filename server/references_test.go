package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestReferenceIndex(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	root := c.create(t, "根页", nil)
	target := c.create(t, "会议记录", root)
	foreign := other.create(t, "其他用户", nil)
	id := uuid.NewString()
	link := func(href string) M {
		return M{"type": "text", "text": "正文", "marks": []M{{"type": "link", "attrs": M{"href": href}}}}
	}
	body := M{"title": "周报", "doc": M{"type": "doc", "content": []M{
		{"type": "blockquote", "content": []M{{"type": "paragraph", "attrs": M{"id": id}, "content": []M{
			link("/p/" + target), link("/p/" + strings.ToUpper(target) + "#b-" + uuid.NewString()), link("/p/" + foreign),
		}}}},
	}}}
	source := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", body, 201))
	other.call(t, "POST", "pages", M{"title": "其他用户的来源", "doc": M{"type": "doc", "content": []M{
		{"type": "paragraph", "content": []M{link("/p/" + target)}},
	}}}, 201)
	leaf := c.create(t, "二级", source.ID)
	path := "pages/" + target + "/backlinks"
	check := func(n int) {
		t.Helper()
		result := parsePageResult[struct{ Hits []searchHit }](t, c.call(t, "GET", path, nil, 200))
		if len(result.Hits) != n || n > 0 && (result.Hits[0].PageID != source.ID || *result.Hits[0].BlockID != id) {
			t.Fatalf("wanted %d backlink(s) to nested paragraph, got %+v", n, result.Hits)
		}
	}
	check(1)
	other.call(t, "GET", "pages/"+target+"/graph", nil, 404)
	if hit := other.call(t, "GET", path, nil, 200); strings.Contains(string(hit), source.ID) {
		t.Fatal("foreign source disclosed")
	}
	anonymous := pagesClient{mux: c.mux, cookie: &http.Cookie{Name: sessionName, Value: "invalid"}}
	anonymous.call(t, "GET", path, nil, 401)
	anonymous.call(t, "GET", "pages/"+target+"/graph", nil, 401)
	verifyGraph := func(params string, count int, included ...string) {
		t.Helper()
		response := c.call(t, "GET", "pages/"+target+"/graph?"+params, nil, 200)
		got := parsePageResult[struct{ Nodes []struct{ ID string } }](t, response)
		if len(got.Nodes) != count || strings.Contains(string(response), foreign) {
			t.Fatal(string(response))
		}
		for _, id := range included {
			if !strings.Contains(string(response), id) {
				t.Fatal(string(response))
			}
		}
	}
	verifyGraph("", 3, root, source.ID)
	verifyGraph("depth=2", 4, leaf)
	verifyGraph("links=0", 2, root)
	verifyGraph("tree=0", 2, source.ID)
	// Simulate a database upgrade, then check the normal reindex path too.
	if _, err := a.db.Exec(t.Context(), `ALTER TABLE blocks DROP COLUMN linked_pages;
		DELETE FROM schema_migrations WHERE name='006_references.sql'`); err != nil {
		t.Fatal(err)
	}
	if err := a.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	check(1)
	if _, err := a.reindex(t.Context()); err != nil {
		t.Fatal(err)
	}
	check(1)
	base := "pages/" + source.ID
	c.call(t, "DELETE", base, nil, 200)
	check(0)
	verifyGraph("depth=2", 2, root)
	c.call(t, "POST", base+"/restore", nil, 200)
	check(1)
	c.call(t, "PUT", base+"/content", M{"baseVersion": 1, "baseInstanceId": source.InstanceID, "key": "replace", "doc": json.RawMessage(defaultDoc)}, 200)
	check(0)
	c.call(t, "POST", base+"/history/1/restore", M{"baseVersion": 2, "baseInstanceId": source.InstanceID, "key": "restore"}, 200)
	check(1)
	// A live edit replaces the source before a history checkpoint is made.
	ctx := t.Context()
	err := a.write(ctx, func(tx pgx.Tx) error {
		room := liveRoom{page: source.ID}
		if err := tx.QueryRow(ctx, "SELECT owner_id FROM pages WHERE id=$1", room.page).Scan(&room.owner); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO live_documents(page_id) VALUES($1)", room.page); err != nil {
			return err
		}
		doc := json.RawMessage(`{"type":"doc","content":[{"type":"paragraph","attrs":{"id":"` + id + `"}}]}`)
		return room.commit(ctx, tx, liveRequest{Doc: doc, State: []byte("state")}, false)
	})
	if err != nil {
		t.Fatal(err)
	}
	check(0)
	for range 34 {
		c.create(t, "子页面", target)
	}
	verifyGraph("depth=2", 32)
}

func TestSearchDateAndParagraphs(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	root := c.create(t, "abc", nil)
	if _, err := a.db.Exec(t.Context(), "UPDATE pages SET updated_at='2000-01-01T00:00:00Z' WHERE id=$1", root); err != nil {
		t.Fatal(err)
	}
	var wanted string
	for i, date := range []string{"2026-03-02T00:00:00+08:00", "2026-03-03T00:00:00+08:00", "2026-03-01T23:59:59+08:00"} {
		content := make([]M, 110)
		if i == 0 {
			content = content[:1]
		}
		for j := range content {
			content[j] = M{"type": "paragraph", "content": []M{{"type": "text", "text": "abc"}}}
		}
		p := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "abc", "parentId": root, "doc": M{"type": "doc", "content": content}}, 201))
		if i == 0 {
			wanted = p.ID
		}
		if _, err := a.db.Exec(t.Context(), "UPDATE pages SET updated_at=$1::text::timestamptz WHERE id=$2", date, p.ID); err != nil {
			t.Fatal(err)
		}
	}
	const q = "search?q=abc"
	const rangeQuery = q + "&from=2026-03-01T16:00:00Z&until=2026-03-02T16:00:00Z"
	c.call(t, "GET", q+"&from=bad", nil, 400)
	c.call(t, "GET", q+"&kind=invalid", nil, 400)
	byDate := parsePageResult[[]searchHit](t, c.call(t, "GET", strings.Replace(rangeQuery, "q=abc", "q=", 1), nil, 200))
	if len(byDate) != 1 || byDate[0].PageID != wanted || byDate[0].BlockID != nil {
		t.Fatal(byDate)
	}
	for _, scope := range []string{"", "&root=" + root} {
		for _, kind := range []string{"titles", "blocks"} {
			hits := parsePageResult[[]searchHit](t, c.call(t, "GET", rangeQuery+scope+"&kind="+kind, nil, 200))
			if len(hits) != 1 || hits[0].PageID != wanted || (hits[0].BlockID != nil) != (kind == "blocks") {
				t.Fatal(kind, scope, hits)
			}
		}
	}
}
