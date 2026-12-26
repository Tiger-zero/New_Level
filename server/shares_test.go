package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/google/uuid"
)

func grantLink(t *testing.T, c pagesClient, id, mode string) string {
	t.Helper()
	got := parsePageResult[struct{ Mode, Token string }](t, c.call(t, "PUT", "pages/"+id+"/share", M{"mode": mode}, 200))
	if len(got.Token) != 43 || got.Mode != mode {
		t.Fatal("missing token or wrong mode")
	}
	return got.Token
}

type shareClient struct {
	api    http.Handler
	token  string
	cookie *http.Cookie
}

func (c shareClient) request(method, path string, body M) *httptest.ResponseRecorder {
	data, _ := json.Marshal(body)
	req := httptest.NewRequest(method, "/api/"+path, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/json")
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	if c.cookie != nil {
		req.AddCookie(c.cookie)
	}
	w := httptest.NewRecorder()
	c.api.ServeHTTP(w, req)
	return w
}

func (c shareClient) call(t *testing.T, method, path string, body M, status int) []byte {
	t.Helper()
	w := c.request(method, path, body)
	if w.Code != status {
		t.Fatalf("%s %s: got %d, expected %d, %s", method, path, w.Code, status, w.Body.String())
	}
	if !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
		t.Fatal("share response must not be cached")
	}
	return w.Body.Bytes()
}

func TestShareLiveBootstrap(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	id := owner.create(t, "共享页面", nil)
	guest := shareClient{api: node.api, cookie: owner.cookie}
	check := func(path, mode string, live, wantDoc bool) {
		t.Helper()
		page := parsePageResult[M](t, guest.call(t, "GET", path, nil, 200))
		doc, hasDoc := page["doc"]
		if page["id"] != id || page["mode"] != mode || page["live"] != live || page["instanceId"] == nil ||
			page["title"] != "共享页面" || page["version"] != float64(1) || hasDoc != wantDoc || (wantDoc && doc == nil) {
			t.Fatal("incorrect share bootstrap for", mode, path)
		}
	}
	const bootstrap = "share?live=1"
	guest.call(t, "GET", bootstrap, nil, 404)
	guest.token = grantLink(t, owner, id, "read")
	check(bootstrap, "read", false, true)
	form := parsePageResult[M](t, owner.call(t, "PUT", "pages/"+id+"/share", M{"mode": "write", "formOnly": true}, 200))
	guest.token = form["token"].(string)
	check(bootstrap, "form", false, true)
	guest.token = grantLink(t, owner, id, "write")
	check(bootstrap, "write", true, false)
	check("share", "write", true, true)
	a.live = nil
	check(bootstrap, "write", false, true)
	owner.call(t, "DELETE", "pages/"+id+"/share", nil, 200)
	guest.call(t, "GET", bootstrap, nil, 404)
}

func TestSharePermissions(t *testing.T) {
	a := testApp(t)
	owner, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerShares(owner.mux)
	a.registerShares(other.mux)
	parent := owner.create(t, "未分享的上级", nil)
	id := owner.create(t, "本页", parent)
	child := owner.create(t, "未分享的下级", id)
	path := "pages/" + id + "/share"
	mode := func(expected string) {
		t.Helper()
		info := parsePageResult[M](t, owner.call(t, "GET", path, nil, 200))
		if len(info) != 3 || info["live"] != false || info["mode"] != expected || info["version"] != float64(1) {
			t.Fatal("unexpected owner status")
		}
	}
	mode("off")
	owner.call(t, "PUT", path, M{}, 400)
	owner.call(t, "PUT", path, M{"mode": "edit"}, 400)
	other.call(t, "PUT", path, M{"mode": "write"}, 404)
	other.call(t, "DELETE", path, nil, 404)
	other.call(t, "GET", path, nil, 404)
	guest := shareClient{api: a.routes(nil)}
	guest.call(t, "PUT", path, M{"mode": "write"}, 401)
	guest.call(t, "GET", "share", nil, 404)
	guest.token = grantLink(t, owner, id, "read")
	mode("read")
	var stored string
	if err := a.db.QueryRow(t.Context(), "SELECT share_token_hash FROM pages WHERE id=$1", id).Scan(&stored); err != nil || stored != sessionDigest(guest.token) {
		t.Fatal("grant must store only a one-way token digest", err)
	}
	data := parsePageResult[M](t, guest.call(t, "GET", "share?id="+child, nil, 200))
	if len(data) != 7 || data["live"] != false || data["id"] != id || data["mode"] != "read" || data["title"] != "本页" {
		t.Fatal("access was not scoped to this page", data)
	}
	for _, route := range []string{"pages", "pages/" + child, "pages/" + id + "/history", "pages/" + id, "search?q=x", path} {
		guest.call(t, "GET", route, nil, 401)
	}
	guest.call(t, "POST", "assets", nil, 401)
	guest.call(t, "DELETE", path, nil, 401)
	save := M{"baseInstanceId": data["instanceId"], "baseVersion": 1, "key": uuid.NewString(), "doc": data["doc"]}
	guest.call(t, "PUT", "share/content", save, 403)
	guest.call(t, "PUT", "share/content", nil, 403) // denied before parsing
	guest.cookie = owner.cookie
	guest.call(t, "PUT", "share/content", save, 403)
	guest.token = ""
	guest.call(t, "GET", "share", nil, 404)
	guest.cookie = nil
	readToken := grantLink(t, owner, id, "read")
	writeToken := grantLink(t, owner, id, "write")
	mode("write")
	guest.token = readToken
	guest.call(t, "GET", "share/status", nil, 404)
	guest.call(t, "PUT", "share/content", save, 404)
	guest.token = writeToken
	guest.call(t, "GET", "share", nil, 200)
	grantLink(t, owner, id, "read")
	guest.call(t, "PUT", "share/content", save, 404)
	guest.token = grantLink(t, owner, id, "write")
	owner.call(t, "DELETE", path, nil, 200)
	mode("off")
	guest.call(t, "PUT", "share/content", save, 404)
	guest.token = grantLink(t, owner, id, "write")
	owner.call(t, "DELETE", "pages/"+parent, nil, 200)
	guest.call(t, "GET", "share", nil, 404)
	owner.call(t, "PUT", path, M{"mode": "write"}, 404)
	owner.call(t, "POST", "pages/"+parent+"/restore", nil, 200)
	guest.call(t, "GET", "share", nil, 404)
	mode("off")
	guest.token = grantLink(t, owner, id, "write")
	// A backup from before revocation may still contain the old hash.
	if _, err := a.db.Exec(t.Context(), "UPDATE backup_settings SET instance_id=gen_random_uuid()"); err != nil {
		t.Fatal(err)
	}
	mode("off")
	guest.call(t, "GET", "share", nil, 404)
	guest.call(t, "PUT", "share/content", save, 404)
}

func TestShareConcurrentSaveAndReplay(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "项目计划", nil)
	other := owner.create(t, "私有", nil)
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	snap := parsePageResult[M](t, guest.call(t, "GET", "share", nil, 200))
	change := func(text string) M {
		content := []M{{"type": "paragraph", "content": []M{{"type": "text", "text": text}}}}
		return M{"baseInstanceId": snap["instanceId"], "baseVersion": 1, "key": uuid.NewString(), "doc": M{"type": "doc", "content": content}, "id": other}
	}
	one, two := change("访客甲提交"), change("访客乙提交")
	answers := make(chan *httptest.ResponseRecorder, 2)
	for _, request := range []M{one, two} {
		go func() { answers <- guest.request("PUT", "share/content", request) }()
	}
	success, conflict := <-answers, <-answers
	if success.Code != 200 {
		success, conflict = conflict, success
	}
	if success.Code != 200 || conflict.Code != 409 {
		t.Fatal(success.Code, conflict.Code)
	}
	latest := parsePageResult[M](t, conflict.Body.Bytes())
	if latest["version"] != float64(2) || latest["doc"] == nil || latest["instanceId"] != snap["instanceId"] {
		t.Fatal(latest)
	}
	if strings.Contains(conflict.Body.String(), "访客乙提交") {
		one, two = two, one
	}
	guest.call(t, "PUT", "share/content", one, 200)
	two["key"] = one["key"]
	guest.call(t, "PUT", "share/content", two, 400)
	status := parsePageResult[M](t, guest.call(t, "GET", "share/status", nil, 200))
	if len(status) != 3 || status["live"] != false || status["version"] != float64(2) || status["mode"] != "write" {
		t.Fatal(status)
	}
	path := "pages/" + id
	ownerStatus := parsePageResult[M](t, owner.call(t, "GET", path+"/share", nil, 200))
	if ownerStatus["version"] != status["version"] {
		t.Fatal("missing pending guest revision")
	}
	if prior := parsePageResult[pageSnapshot](t, owner.call(t, "GET", "pages/"+other, nil, 200)); prior.Version != 1 {
		t.Fatal("modified an unshared page")
	}
	revs := parsePageResult[[]versionSummary](t, owner.call(t, "GET", path+"/history", nil, 200))
	if len(revs) != 2 || !revs[0].Guest || revs[1].Guest {
		t.Fatal(revs)
	}
	// Distinct owner and share idempotency namespaces. Normal restore stays available to the owner.
	owner.call(t, "POST", path+"/history/1/restore", M{"baseVersion": 2, "baseInstanceId": snap["instanceId"], "key": one["key"]}, 200)
	rev := parsePageResult[M](t, owner.call(t, "GET", path+"/history/3", nil, 200))
	if rev["guest"] != false {
		t.Fatal("owner restore misattributed")
	}
	owner.call(t, "DELETE", path+"/share", nil, 200)
	guest.call(t, "PUT", "share/content", one, 404)
}

func waitForQueuedSave(t *testing.T, a *App, blocker uint32) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		var blocked bool
		err := a.db.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                AND wait_event_type='Lock' AND $1::int=ANY(pg_blocking_pids(pid)))`, int(blocker)).Scan(&blocked)
		if err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		select {
		case <-deadline:
			t.Fatal("guest save did not reach page lock")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// A valid link can be revoked while a visitor's save is waiting for the row
// lock. The save must recheck its grant on the row that actually gets locked.
func TestShareRevocationWinsQueuedSave(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "撤销分享", nil)
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	snap := parsePageResult[M](t, guest.call(t, "GET", "share", nil, 200))
	body := M{"baseInstanceId": snap["instanceId"], "baseVersion": 1, "key": uuid.NewString(), "doc": snap["doc"]}
	ctx := t.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "UPDATE pages SET share_token_hash=NULL,share_mode=NULL,share_instance_id=NULL WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- guest.request("PUT", "share/content", body) }()
	waitForQueuedSave(t, a, tx.Conn().PgConn().PID())
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := (<-done).Code; got != 404 {
		t.Fatal("revoked link accepted or leaked page data", got)
	}
	page := parsePageResult[pageSnapshot](t, owner.call(t, "GET", "pages/"+id, nil, 200))
	if page.Version != 1 {
		t.Fatal("revoked save generated a version")
	}
}

func TestShareAssetScope(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "文件分享", nil)
	path := "pages/" + id
	const payload = "同一物理文件的独立附件记录"
	hash := sessionDigest(payload)
	file := assetPath(a.assetDir, hash)
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(payload), 0600); err != nil {
		t.Fatal(err)
	}
	asset := func() string {
		t.Helper()
		var assetID string
		err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
          SELECT owner_id,'例子','text/plain',$2,$3 FROM pages WHERE id=$1 RETURNING id`, id, len(payload), hash).Scan(&assetID)
		if err != nil {
			t.Fatal(err)
		}
		return assetID
	}
	publicID, privateID := asset(), asset()
	linkDoc := func(assetID string) M {
		link := M{"type": "link", "attrs": M{"href": "/api/assets/" + assetID, "rel": "noopener noreferrer", "target": nil, "class": nil}}
		return M{"type": "doc", "content": []M{{"type": "paragraph", "content": []M{{"type": "text", "text": "文件", "marks": []M{link}}}}}}
	}
	page := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200))
	request := M{"baseVersion": 1, "baseInstanceId": page.InstanceID, "key": uuid.NewString(), "doc": linkDoc(publicID)}
	owner.call(t, "PUT", path+"/content", request, 200)
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	if got := guest.call(t, "GET", "share/assets/"+publicID, nil, 200); string(got) != payload {
		t.Fatal("wrong attachment")
	}
	guest.call(t, "GET", "share/assets/"+privateID, nil, 404)
	guest.call(t, "GET", "assets/"+publicID, nil, 401)
	request["key"] = uuid.NewString()
	request["baseVersion"] = 2
	request["doc"] = linkDoc(privateID)
	guest.call(t, "PUT", "share/content", request, 403)
	request["doc"] = M{"type": "doc", "content": []M{{"type": "image", "attrs": M{"assetId": privateID, "src": "/api/assets/" + privateID}}}}
	guest.call(t, "PUT", "share/content", request, 403)
	request["doc"] = linkDoc(publicID)
	guest.call(t, "PUT", "share/content", request, 200)
	request["key"] = uuid.NewString()
	request["baseVersion"] = 3
	request["doc"] = json.RawMessage(defaultDoc)
	guest.call(t, "PUT", "share/content", request, 200)
	guest.call(t, "GET", "share/assets/"+publicID, nil, 404)
	request["key"] = uuid.NewString()
	request["baseVersion"] = 4
	request["doc"] = linkDoc(publicID)
	guest.call(t, "PUT", "share/content", request, 403)
}

func TestShareBrowserBoundary(t *testing.T) {
	a := testApp(t)
	api := a.routes(fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("app")}})
	w := httptest.NewRecorder()
	api.ServeHTTP(w, httptest.NewRequest("GET", "/share", nil))
	if w.Code != 200 || w.Body.String() != "app" || w.Header().Get("Referrer-Policy") != "no-referrer" ||
		w.Header().Get("X-Frame-Options") != "DENY" || !strings.Contains(w.Header().Get("X-Robots-Tag"), "noindex") {
		t.Fatal(w.Code, w.Header())
	}
	c := shareClient{api: api}
	for range 60 {
		c.call(t, "PUT", "share/content", nil, 404)
	}
	c.call(t, "POST", "share/comments", nil, 429)
	c.call(t, "GET", "share/status", nil, 404)
}

func TestShareDocumentAttributes(t *testing.T) {
	// Task planning now validates the checked flag even for owner writes.
	malformed := []byte(`{"type":"doc","content":[{"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":["img"]},"content":[{"type":"paragraph"}]}]}]}`)
	if _, err := inspectDocument(malformed, true); err == nil || validateSharedDocument(malformed) == nil {
		t.Fatal("invalid checked flag must fail both validators")
	}
	for _, raw := range []string{
		`{"type":"doc","content":[{"type":"paragraph","attrs":{"style":"display:none"}}]}`,
		`{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"链接","marks":[{"type":"link","attrs":{"href":"https://example.com","class":"ws-dialog"}}]}]}]}`,
		`{"type":"doc","content":[{"type":"table","content":[{"type":"tableRow","content":[{"type":"tableCell","attrs":{"colspan":100000000},"content":[{"type":"paragraph"}]}]}]}]}`,
	} {
		doc, err := inspectDocument([]byte(raw), true)
		if err != nil {
			t.Fatal(err)
		}
		if validateSharedDocument(doc.raw) == nil {
			t.Fatal("unsafe guest attributes accepted", raw)
		}
	}
	doc, err := inspectDocument([]byte(`{"type":"doc","content":[{"type":"table","content":[{"type":"tableRow","content":[{"type":"tableCell","attrs":{"colspan":1,"rowspan":1,"align":null,"colwidth":null},"content":[{"type":"paragraph"}]}]}]}]}`), true)
	if err != nil || validateSharedDocument(doc.raw) != nil {
		t.Fatal("normal table rejected", err)
	}
}
