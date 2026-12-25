package server

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestOwnerExcerpt(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	id, nested := uuid.NewString(), uuid.NewString()
	source := M{"type": "paragraph", "attrs": M{"id": id}, "content": []M{{"type": "text", "text": "来自作者"}}}
	link := M{"type": "link", "attrs": M{"href": "/p/" + uuid.NewString() + "#b-" + id}}
	marker := M{"type": "paragraph", "attrs": M{"id": nested}, "content": []M{{"type": "text", "text": "嵌入原文", "marks": []M{link}}}}
	page := parsePageResult[pageMeta](t, c.call(t, "POST", "pages", M{"title": "手册", "doc": M{"type": "doc", "content": []M{source, marker}}}, 201))
	path := "pages/" + page.ID
	url := path + "/blocks/" + id + "/excerpt"
	hit := parsePageResult[map[string]string](t, c.call(t, "GET", url, nil, 200))
	if hit["text"] != "来自作者" || hit["title"] != "手册" || hit["updatedAt"] == "" {
		t.Fatal(hit)
	}
	other.call(t, "GET", url, nil, 404)
	c.call(t, "GET", path+"/blocks/"+nested+"/excerpt", nil, 404)
	c.call(t, "DELETE", path, nil, 200)
	c.call(t, "GET", url, nil, 404)
}

func TestPrivateImageSearch(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerAssets(c.mux)
	a.registerAssets(other.mux)
	var id string
	if err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
        SELECT user_id,'sample','image/png',12,repeat('a',64) FROM auth_sessions WHERE token_hash=$1 RETURNING id`, sessionDigest(c.cookie.Value)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	block := uuid.NewString()
	image := M{"type": "image", "attrs": M{"id": block, "src": "/api/assets/" + id}}
	page := parsePageResult[pageMeta](t, c.call(t, "POST", "pages", M{"title": "截图", "doc": M{"type": "doc", "content": []M{image}}}, 201))
	url := "assets/" + id + "/text"
	const term = "N4087"
	const search = "search?q=" + term
	c.call(t, "PUT", url, M{"text": strings.Repeat("字", 20001)}, 400)
	c.call(t, "PUT", url, M{"text": term}, 200)
	other.call(t, "PUT", url, M{"text": "overwrite"}, 404)
	other.call(t, "GET", url, nil, 404)
	if got := parsePageResult[M](t, c.call(t, "GET", url, nil, 200)); got["text"] != term {
		t.Fatal(got)
	}
	for _, suffix := range []string{"&kind=blocks", "&kind=titles"} {
		if got := parsePageResult[[]searchHit](t, c.call(t, "GET", search+suffix, nil, 200)); len(got) != 0 {
			t.Fatal(got)
		}
	}
	if got := parsePageResult[[]searchHit](t, other.call(t, "GET", search, nil, 200)); len(got) != 0 {
		t.Fatal(got)
	}
	if strings.Contains(string(c.call(t, "GET", "pages/"+page.ID, nil, 200)), term) {
		t.Fatal("transcript was embedded")
	}
	check := func() {
		got := parsePageResult[[]searchHit](t, c.call(t, "GET", search+"&root="+page.ID, nil, 200))
		if len(got) != 1 || got[0].BlockID == nil || *got[0].BlockID != block || !strings.Contains(got[0].Text, term) {
			t.Fatal(got)
		}
	}
	check()
	if _, err := a.db.Exec(t.Context(), `ALTER TABLE blocks DROP COLUMN image_asset;ALTER TABLE assets DROP COLUMN ocr_text;DELETE FROM schema_migrations WHERE name='015_image_text.sql'`); err != nil {
		t.Fatal(err)
	}
	if err := a.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	c.call(t, "PUT", url, M{"text": term}, 200)
	check()
	if _, err := a.reindex(t.Context()); err != nil {
		t.Fatal(err)
	}
	check()
	c.call(t, "PUT", url, M{"text": ""}, 200)
	if got := parsePageResult[[]searchHit](t, c.call(t, "GET", search, nil, 200)); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestRestoreScopeChanges(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	parent := c.create(t, "资料", nil)
	root := c.create(t, "手册", parent)
	child := c.create(t, "子页", root)
	detached := c.create(t, "单独删除", child)
	c.call(t, "DELETE", "pages/"+detached, nil, 200)
	c.call(t, "DELETE", "pages/"+root, nil, 200)
	url := "pages/" + root + "/restore"
	other.call(t, "GET", url, nil, 404)
	plan := parsePageResult[restoreScope](t, c.call(t, "GET", url, nil, 200))
	if plan.Count != 2 || plan.Destination != "资料" || plan.Token == "" {
		t.Fatal(plan)
	}
	c.call(t, "DELETE", "pages/"+parent, nil, 200)
	c.call(t, "POST", url+"?scope="+plan.Token, nil, 409)
	plan = parsePageResult[restoreScope](t, c.call(t, "GET", url, nil, 200))
	if plan.Count != 2 || plan.Destination != "根目录" {
		t.Fatal(plan)
	}
	c.call(t, "POST", url+"?scope="+plan.Token, nil, 200)
	c.call(t, "GET", "pages/"+child, nil, 200)
	c.call(t, "GET", "pages/"+detached, nil, 404)
}

func TestUnknownCreationDate(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	old := c.create(t, "没有第一版", nil)
	fresh := c.create(t, "有第一版", nil)
	ctx := t.Context()
	if _, err := a.db.Exec(ctx, `WITH copy AS (
        INSERT INTO page_versions(page_id,version,doc) SELECT page_id,2,doc FROM page_versions WHERE page_id=$1 AND version=1 RETURNING page_id
        ) UPDATE pages SET head_version=2 FROM copy WHERE id=copy.page_id`, old); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec(ctx, "DELETE FROM page_versions WHERE page_id=$1 AND version=1", old); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec(ctx, `ALTER TABLE pages DROP COLUMN created_at; DELETE FROM schema_migrations WHERE name='014_created.sql'`); err != nil {
		t.Fatal(err)
	}
	if err := a.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	for _, p := range parsePageResult[[]M](t, c.call(t, "GET", "pages", nil, 200)) {
		date, exists := p["createdAt"]
		if !exists || p["id"] == fresh && date == nil || p["id"] == old && date != nil {
			t.Fatal(p)
		}
	}
}
