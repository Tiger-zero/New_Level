package server

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"testing"

	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/google/uuid"
)

type pagesClient struct {
	cookie *http.Cookie
	mux    *http.ServeMux
}

func newPagesClient(t *testing.T, a *App) pagesClient {
	t.Helper()
	user, token := uuid.NewString(), make([]byte, 32)
	rand.Read(token)
	cookie := &http.Cookie{Name: sessionName, Value: hex.EncodeToString(token)}
	_, err := a.db.Exec(t.Context(), `WITH created AS (
        INSERT INTO users(username,password_hash) VALUES ($1,'test') RETURNING id
    ) INSERT INTO auth_sessions(token_hash,user_id,expires_at)
      SELECT $2,id,now()+interval '10 minutes' FROM created`, user, sessionDigest(cookie.Value))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	a.registerPages(mux)
	return pagesClient{cookie: cookie, mux: mux}
}

func (c pagesClient) request(method, path string, body M) *httptest.ResponseRecorder {
	data, _ := json.Marshal(body)
	req := httptest.NewRequest(method, "/api/"+path, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(c.cookie)
	w := httptest.NewRecorder()
	c.mux.ServeHTTP(w, req)
	return w
}

func (c pagesClient) call(t *testing.T, method, path string, body M, status int) json.RawMessage {
	t.Helper()
	w := c.request(method, path, body)
	if w.Code != status {
		t.Fatalf("%s %s: HTTP %d, expected %d: %s", method, path, w.Code, status, w.Body)
	}
	return w.Body.Bytes()
}

func parsePageResult[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var result T
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func (c pagesClient) create(t *testing.T, title string, parent any) string {
	t.Helper()
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": title, "parentId": parent}, 201))
	if page.Version != 1 || page.InstanceID == "" || page.ID == "" {
		t.Fatal(page)
	}
	return page.ID
}

func TestTodayPage(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	const path, date = "pages/today", "2028-02-29"
	template := M{"type": "doc", "content": []M{
		{"type": "heading", "attrs": M{"level": 2}, "content": []M{{"type": "text", "text": "今日重点"}}},
		{"type": "taskList", "content": []M{{"type": "taskItem", "content": []M{{"type": "paragraph"}}}}},
	}}
	body := M{"date": date, "doc": template}
	for _, bad := range []string{"", "0000-01-01", "2027-02-29", "2028-2-29", date + "T00:00:00Z"} {
		c.call(t, "POST", path, M{"date": bad, "doc": template}, 400)
	}
	c.call(t, "POST", path, M{"date": date, "doc": M{}}, 400)

	var wg sync.WaitGroup
	var responses [2]*httptest.ResponseRecorder
	for i := range responses {
		wg.Go(func() { responses[i] = c.request("POST", path, body) })
	}
	wg.Wait()
	if responses[0].Code == 200 {
		responses[0], responses[1] = responses[1], responses[0]
	}
	if responses[0].Code != 201 || responses[1].Code != 200 {
		t.Fatalf("concurrent daily notes: %d %s / %d %s", responses[0].Code, responses[0].Body, responses[1].Code, responses[1].Body)
	}
	page := parsePageResult[pageMeta](t, responses[0].Body.Bytes())
	if page.ID == "" || page.Title != date || page.Version != 1 || page.Position != 1 || page.ParentID != nil ||
		page != parsePageResult[pageMeta](t, responses[1].Body.Bytes()) {
		t.Fatal(page)
	}
	base := "pages/" + page.ID
	first := parsePageResult[pageSnapshot](t, c.call(t, "GET", base, nil, 200))
	if len(first.Outline) != 1 || first.Outline[0].Text != "今日重点" || !validUUID(first.Outline[0].ID) {
		t.Fatal(first)
	}
	otherPage := parsePageResult[pageMeta](t, other.call(t, "POST", path, body, 201))
	tomorrow := M{"date": "2028-03-01", "doc": template}
	nextDay := parsePageResult[pageMeta](t, c.call(t, "POST", path, tomorrow, 201))
	if otherPage.ID == page.ID || nextDay.ID == page.ID {
		t.Fatal("a different owner or day reused the first page")
	}
	c.call(t, "PATCH", base, M{"title": "回顾", "parentId": nextDay.ID}, 200)
	c.call(t, "PUT", base+"/content", M{"baseVersion": 1, "baseInstanceId": first.InstanceID, "key": "edit", "doc": json.RawMessage(defaultDoc)}, 200)
	moved := parsePageResult[pageMeta](t, c.call(t, "POST", path, body, 200))
	if moved.ID != page.ID || moved.Title != "回顾" || moved.ParentID == nil || *moved.ParentID != nextDay.ID || moved.Version != 2 {
		t.Fatal(moved)
	}
	c.call(t, "DELETE", "pages/"+nextDay.ID, nil, 200)
	if err := parsePageResult[M](t, c.call(t, "POST", path, body, 409)); err["message"] != "今日速记已在回收站，请先恢复" {
		t.Fatal(err)
	}
	other.call(t, "POST", path, body, 200)
	c.call(t, "POST", base+"/restore", nil, 200)
	restored := parsePageResult[pageMeta](t, c.call(t, "POST", path, body, 200))
	if restored.ID != page.ID || restored.ParentID != nil || restored.Version != 2 {
		t.Fatal(restored)
	}
	// Simulate removal of the remaining trashed page in this isolated test DB.
	if _, err := a.db.Exec(t.Context(), `WITH
	    removed_blocks AS (DELETE FROM blocks WHERE page_id=$1),
	    removed_versions AS (DELETE FROM page_versions WHERE page_id=$1)
	    DELETE FROM pages WHERE id=$1 AND deleted_at IS NOT NULL`, nextDay.ID); err != nil {
		t.Fatal(err)
	}
	if replacement := parsePageResult[pageMeta](t, c.call(t, "POST", path, tomorrow, 201)); replacement.ID == nextDay.ID {
		t.Fatal("a removed daily note was not replaced")
	}
}

func TestTodayPageUpgrade(t *testing.T) {
	a := testEmptyApp(t)
	ctx := t.Context()
	initial, err := migrations.SQL.ReadFile("001_thinkflow.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec(ctx, string(initial)+`
        CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
        INSERT INTO schema_migrations(name) VALUES ('001_thinkflow.sql')`); err != nil {
		t.Fatal(err)
	}
	c := newPagesClient(t, a)
	if _, err := a.db.Exec(ctx, `WITH old_page AS (
            INSERT INTO pages(owner_id,title,position) SELECT id,'2028-03-01',1 FROM users RETURNING id
        ) INSERT INTO page_versions(page_id,version,doc) SELECT id,1,$1 FROM old_page`, defaultDoc); err != nil {
		t.Fatal(err)
	}
	if err := a.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	c.call(t, "POST", "pages/today", M{"date": "2028-03-01", "doc": json.RawMessage(defaultDoc)}, 201)
	pages := parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200))
	if len(pages) != 2 || pages[0].Title != "2028-03-01" || pages[1].Title != pages[0].Title {
		t.Fatal("a preexisting page with the same title must stay independent", pages)
	}
}

func TestPageConcurrencyReplayHistorySearch(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	other := newPagesClient(t, a)
	toc, heading := uuid.NewString(), uuid.NewString()
	doc := func(s string) M {
		return M{"type": "doc", "content": []M{
			{"type": "tableOfContents", "attrs": M{"id": toc}},
			{"type": "heading", "attrs": M{"id": heading, "level": 2}, "content": []M{{"type": "text", "text": s}}},
		}}
	}
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "手册", "doc": doc("装配须知")}, 201))
	base := "pages/" + page.ID
	get := func() pageSnapshot { return parsePageResult[pageSnapshot](t, c.call(t, "GET", base, nil, 200)) }
	save := func(key, text string) M {
		return M{"baseVersion": 1, "baseInstanceId": page.InstanceID, "key": key, "doc": doc(text)}
	}
	other.call(t, "GET", base, nil, 404)
	other.call(t, "PUT", base+"/content", save("outside", "外部"), 404)
	for _, instance := range []string{"", uuid.NewString()} {
		for method, path := range map[string]string{"PUT": "/content", "POST": "/history/1/restore"} {
			body := save("unknown", "旧草稿")
			body["baseInstanceId"] = instance
			conflict := parsePageResult[pageSnapshot](t, c.call(t, method, base+path, body, 409))
			if conflict.Version != 1 || conflict.InstanceID != page.InstanceID || len(conflict.Doc) == 0 {
				t.Fatal(conflict)
			}
		}
	}
	requests := []M{save("a", "电控盒甲_%"), save("b", "电控盒乙_%")}
	var wg sync.WaitGroup
	var results [2]*httptest.ResponseRecorder
	for i := range requests {
		wg.Go(func() { results[i] = c.request("PUT", base+"/content", requests[i]) })
	}
	wg.Wait()
	win := 0
	if results[1].Code == 200 {
		win = 1
	}
	if results[win].Code != 200 || results[1-win].Code != 409 {
		t.Fatalf("concurrent updates: %s / %s", results[0].Body, results[1].Body)
	}
	if loser := parsePageResult[pageSnapshot](t, results[1-win].Body.Bytes()); loser.Version != 2 || loser.InstanceID != page.InstanceID {
		t.Fatal(loser)
	}
	ok := requests[win]
	c.call(t, "PUT", base+"/content", ok, 200)
	c.call(t, "PUT", base+"/content", save(ok["key"].(string), "不同的内容"), 400)
	stale := save(ok["key"].(string), "旧数据")
	stale["baseInstanceId"] = uuid.NewString()
	c.call(t, "PUT", base+"/content", stale, 409)
	for _, q := range []string{"盒", "电控", "电控盒", "_%", "盒甲_%", "电_盒", "盒%乙"} {
		path := "search?q=" + url.QueryEscape(q)
		hits := parsePageResult[[]searchHit](t, c.call(t, "GET", path, nil, 200))
		expect := q != "电_盒" && q != "盒%乙" && (q != "盒甲_%" || win == 0)
		if expect && (len(hits) != 1 || hits[0].BlockID == nil || *hits[0].BlockID != heading || hits[0].PageID != page.ID) || !expect && len(hits) != 0 {
			t.Fatalf("%s: %+v", q, hits)
		}
		if string(other.call(t, "GET", path, nil, 200)) != "[]" {
			t.Fatal("search returned foreign data")
		}
	}
	bad := M{"baseVersion": 2, "baseInstanceId": page.InstanceID, "key": "invalid", "doc": M{"type": "doc", "content": []M{{"type": "table"}}}}
	c.call(t, "PUT", base+"/content", bad, 400)
	if get().Version != 2 {
		t.Fatal("invalid document changed head")
	}
	c.call(t, "POST", base+"/history/1/restore", M{"baseVersion": 2, "baseInstanceId": page.InstanceID, "key": "restore"}, 200)
	replay := parsePageResult[map[string]int](t, c.call(t, "PUT", base+"/content", ok, 200))
	if replay["version"] != 2 || replay["headVersion"] != 3 {
		t.Fatal(replay)
	}
	now := get()
	if now.Version != 3 || len(now.Outline) != 1 || now.Outline[0].Text != "装配须知" || now.Outline[0].ID != heading {
		t.Fatal(now)
	}
	restored := parsePageResult[editorNode](t, now.Doc)
	if len(restored.Content) != 2 || restored.Content[0].Type != "tableOfContents" || restored.Content[0].Attrs["id"] != toc {
		t.Fatalf("lost table of contents on history restore: %+v", restored)
	}
	c.call(t, "PATCH", base+"/history/2", M{"pinned": true}, 200)
	history := parsePageResult[[]versionSummary](t, c.call(t, "GET", base+"/history?before=3&limit=1", nil, 200))
	if len(history) != 1 || !history[0].Pinned || history[0].Version != 2 {
		t.Fatal(history)
	}
	c.call(t, "GET", base+"/history?limit=201", nil, 400)
	if _, err := a.db.Exec(t.Context(), "DELETE FROM blocks"); err != nil {
		t.Fatal(err)
	}
	if count, err := a.reindex(t.Context()); err != nil || count != 1 {
		t.Fatal(count, err)
	}
	if len(parsePageResult[[]searchHit](t, c.call(t, "GET", "search?q="+url.QueryEscape("装配"), nil, 200))) != 1 {
		t.Fatal("reindex did not restore hit")
	}
}

func TestPageTreeRestore(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	parent := c.create(t, "目录", nil)
	A, B, C, D := c.create(t, "A", parent), c.create(t, "B", parent), c.create(t, "C", parent), c.create(t, "D", parent)
	child := c.create(t, "配件", B)
	grandchild := c.create(t, "表格", child)
	list := func(parent string) []string {
		var ids []string
		for _, p := range parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)) {
			if p.ParentID != nil && *p.ParentID == parent && p.DeletedAt == nil {
				ids = append(ids, p.ID)
				if p.Position != int64(len(ids)) {
					t.Fatalf("position %s=%d want %d", p.Title, p.Position, len(ids))
				}
			}
		}
		return ids
	}
	c.call(t, "PATCH", "pages/"+parent, M{"parentId": grandchild}, 400)
	c.call(t, "DELETE", "pages/"+grandchild, nil, 200)
	c.call(t, "DELETE", "pages/"+B, nil, 200)
	c.call(t, "PATCH", "pages/"+D, M{"position": 1}, 200)
	restore := parsePageResult[M](t, c.call(t, "POST", "pages/"+B+"/restore", nil, 200))
	if restore["restored"] != float64(2) {
		t.Fatal(restore)
	}
	c.call(t, "GET", "pages/"+grandchild, nil, 404)
	if ids := list(parent); !slices.Equal(ids, []string{A, B, D, C}) {
		t.Fatal(ids)
	}
	c.call(t, "PATCH", "pages/"+C, M{"position": 2}, 200)
	if ids := list(parent); !slices.Equal(ids, []string{A, B, C, D}) {
		t.Fatal(ids)
	}
	c.call(t, "DELETE", "pages/"+parent, nil, 200)
	c.call(t, "POST", "pages/"+B+"/restore", nil, 200)
	c.call(t, "POST", "pages/"+parent+"/restore", nil, 200)
	if p := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+B, nil, 200)); p.ParentID != nil {
		t.Fatal("orphan reattached")
	}
}

func TestPageAttachmentOwnershipAndHistory(t *testing.T) {
	a := testApp(t)
	c := newPagesClient(t, a)
	other := newPagesClient(t, a)
	var asset string
	err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
        SELECT user_id,'配图.png','image/png',1,repeat('a',64) FROM auth_sessions WHERE token_hash=$1 RETURNING id`, sessionDigest(c.cookie.Value)).Scan(&asset)
	if err != nil {
		t.Fatal(err)
	}
	block := uuid.NewString()
	doc := M{"type": "doc", "content": []M{
		{"type": "image", "attrs": M{"id": block, "assetId": asset, "src": "/api/assets/" + asset}},
		{"type": "paragraph", "content": []M{{"type": "text", "text": "图片链接", "marks": []M{{"type": "link", "attrs": M{"href": "/api/assets/" + asset}}}}}},
	}}
	body := M{"title": "图片", "doc": doc}
	other.call(t, "POST", "pages", body, 400)
	snapshot := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", body, 201))
	c.call(t, "POST", "pages", body, 400) // Block ID already belongs to the first page.
	other.call(t, "POST", "pages", M{"title": "子页面", "parentId": snapshot.ID}, 400)
	c.call(t, "PUT", "pages/"+snapshot.ID+"/content", M{"key": "remove", "baseVersion": 1, "baseInstanceId": snapshot.InstanceID, "doc": json.RawMessage(defaultDoc)}, 200)
	var count, version int
	if err := a.db.QueryRow(t.Context(), "SELECT count(*),min(version) FROM version_assets WHERE page_id=$1 AND asset_id=$2", snapshot.ID, asset).Scan(&count, &version); err != nil || count != 1 || version != 1 {
		t.Fatalf("attachment links: %d v%d %v", count, version, err)
	}
	if got := parsePageResult[[]pageMeta](t, c.call(t, "GET", "pages", nil, 200)); len(got) != 1 || got[0].Version != 2 {
		t.Fatal(got)
	}
}
