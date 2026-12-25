package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const liveTestSecret = "test-only-key-for-collaboration-1234"

func TestLiveConfigAndCredentials(t *testing.T) {
	if c, err := newCollaboration("", ""); err != nil || c != nil {
		t.Fatal("standalone mode", err)
	}
	for _, pair := range [][2]string{{"", liveTestSecret}, {"http://localhost", "too-short"}, {"http://localhost", liveTestSecret + "\n"}, {"file:///tmp", liveTestSecret}, {"http://localhost/other", liveTestSecret}} {
		if _, err := newCollaboration(pair[0], pair[1]); err == nil {
			t.Fatal("invalid collaboration configuration accepted")
		}
	}
	c, err := newCollaboration("http://collaboration:1234", liveTestSecret)
	if err != nil {
		t.Fatal(err)
	}
	for _, permit := range []bool{true, false} {
		token, err := c.issue(liveGrant{room: "a"}, permit)
		if err != nil {
			t.Fatal(err)
		}
		g := c.grants[token]
		g.expires = time.Now().Add(-time.Second)
		c.grants[token] = g
		if _, err = c.access(token, "a", !permit); err == nil {
			t.Fatal("expired credential accepted")
		}
	}
}

func TestLiveProxyBoundary(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.RequestURI != "/" || r.Method != "GET" || r.Header.Get("Upgrade") != "websocket" || r.Header.Get("Sec-WebSocket-Key") == "" ||
			r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Forwarded-For") != "" {
			t.Errorf("unexpected upstream request: %s %q", r.RequestURI, r.Header)
		}
		w.WriteHeader(204)
	}))
	defer upstream.Close()
	c, err := newCollaboration(upstream.URL, liveTestSecret)
	if err != nil {
		t.Fatal(err)
	}
	a := &App{live: c}
	api := a.routes(nil)
	request := func(origin, upgrade string, want int) {
		t.Helper()
		req := httptest.NewRequest("GET", "http://example.org/api/live/socket?token=private", nil)
		req.Header.Set("Origin", origin)
		req.Header.Set("Connection", "keep-alive, Upgrade")
		req.Header.Set("Upgrade", upgrade)
		req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
		req.Header.Set("Sec-WebSocket-Version", "13")
		req.Header.Set("Authorization", "Bearer private")
		req.Header.Set("X-Forwarded-For", "127.0.0.1")
		req.AddCookie(&http.Cookie{Name: sessionName, Value: "private"})
		w := httptest.NewRecorder()
		api.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("proxy status %d, want %d: %s", w.Code, want, w.Body)
		}
	}
	request("", "websocket", 403)
	request("https://untrusted.example", "websocket", 403)
	request("http://example.org", "other", 400)
	request("http://example.org", "websocket", 204)
	a.origin = "https://public.example"
	request("https://public.example", "websocket", 204)
}

func liveApp(t *testing.T) (*App, pagesClient, shareClient, chan string) {
	t.Helper()
	invalidations := make(chan string, 8)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b struct{ Room string }
		if r.Method != "POST" || r.URL.Path != "/invalidate" || r.Header.Get("Authorization") != "Bearer "+liveTestSecret || json.NewDecoder(r.Body).Decode(&b) != nil || b.Room == "" {
			t.Error("invalid room eviction request")
			w.WriteHeader(400)
			return
		}
		invalidations <- b.Room
		w.WriteHeader(204)
	}))
	t.Cleanup(upstream.Close)
	a := testApp(t)
	var err error
	a.live, err = newCollaboration(upstream.URL, liveTestSecret)
	if err != nil {
		t.Fatal(err)
	}
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	a.registerLive(owner.mux)
	return a, owner, shareClient{api: a.routes(nil), token: liveTestSecret}, invalidations
}

type liveJoin struct {
	Room, Permit, State string
	Version, Seq        int
	Guest, Dirty        bool
	Doc                 json.RawMessage
}

func (c shareClient) connect(t *testing.T, body []byte) liveJoin {
	t.Helper()
	ticket := parsePageResult[map[string]string](t, body)
	if len(ticket["ticket"]) != 43 {
		t.Fatal("missing ticket")
	}
	join := M{"action": "join", "ticket": ticket["ticket"], "room": ticket["room"]}
	j := parsePageResult[liveJoin](t, c.call(t, "POST", "live/internal", join, 200))
	j.Room = ticket["room"]
	if len(j.Permit) != 43 || j.Permit == ticket["ticket"] || len(j.Doc) == 0 {
		t.Fatal("missing permit or snapshot")
	}
	c.call(t, "POST", "live/internal", join, 403)
	return j
}

func (j liveJoin) action(action string, seq int, doc any) M {
	return M{"action": action, "room": j.Room, "ticket": j.Permit, "seq": seq, "doc": doc, "state": "AQID"}
}
func liveDoc(body string) M {
	return M{"type": "doc", "content": []M{{"type": "paragraph", "attrs": M{"id": uuid.NewString()}, "content": []M{{"type": "text", "text": body}}}}}
}

func TestLiveAuthorizationRotationAndDelete(t *testing.T) {
	a, owner, node, evicted := liveApp(t)
	parent := owner.create(t, "私有上级", nil)
	id := owner.create(t, "协作页面", parent)
	path := "pages/" + id
	owner.call(t, "POST", path+"/live", nil, 403)
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "read"), cookie: owner.cookie}
	guest.call(t, "POST", "share/live", nil, 403)
	owner.call(t, "POST", path+"/live", nil, 403)
	if data := parsePageResult[M](t, guest.call(t, "GET", "share", nil, 200)); data["live"] != false {
		t.Fatal("read-only grant became live")
	}
	guest.token = grantLink(t, owner, id, "write")
	other := shareClient{api: node.api, cookie: newPagesClient(t, a).cookie}
	other.call(t, "POST", path+"/live", nil, 404)
	other.call(t, "POST", "share/live", nil, 404)
	for _, route := range []string{path, path + "/share", "share", "share/status"} {
		if data := parsePageResult[M](t, guest.call(t, "GET", route, nil, 200)); data["live"] != true {
			t.Fatal("missing live flag", route)
		}
	}
	ticket := guest.call(t, "POST", "share/live", nil, 200)
	if strings.Contains(string(ticket), guest.token) || strings.Contains(string(ticket), owner.cookie.Value) {
		t.Fatal("credential disclosure")
	}
	one := parsePageResult[M](t, ticket)
	guest.call(t, "POST", "live/internal", one, 403)
	one["action"] = "check"
	node.call(t, "POST", "live/internal", one, 403)
	one["action"] = "join"
	one["room"] = "other"
	node.call(t, "POST", "live/internal", one, 403)
	visitor := node.connect(t, ticket)
	editor := node.connect(t, owner.call(t, "POST", path+"/live", nil, 200))
	if visitor.Room != editor.Room || !strings.HasPrefix(visitor.Room, id+":") || !visitor.Guest || editor.Guest || visitor.Seq != 0 || editor.Version != 1 || visitor.State != "" {
		t.Fatal("incorrect initial state or roles")
	}
	node.call(t, "POST", "live/internal", editor.action("join", 0, nil), 403)
	node.call(t, "POST", "live/internal", visitor.action("commit", 0, liveDoc("访客的最新内容")), 200)
	for _, route := range []string{path, "share"} {
		if got := guest.call(t, "GET", route, nil, 200); !strings.Contains(string(got), "访客的最新内容") {
			t.Fatal("stale response before checkpoint")
		}
	}
	oldTicket := guest.call(t, "POST", "share/live", nil, 200)
	guest.token = grantLink(t, owner, id, "write")
	select {
	case got := <-evicted:
		if got != editor.Room {
			t.Fatal("evicted wrong room")
		}
	default:
		t.Fatal("missing invalidation")
	}
	for _, j := range []liveJoin{visitor, editor} {
		node.call(t, "POST", "live/internal", j.action("check", 1, nil), 403)
		node.call(t, "POST", "live/internal", j.action("commit", 1, liveDoc("过期保存")), 403)
	}
	old := parsePageResult[M](t, oldTicket)
	old["action"] = "join"
	node.call(t, "POST", "live/internal", old, 403)
	next := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	if next.Room == visitor.Room || next.Version != 2 || next.Seq != 0 || next.State != "" || !strings.Contains(string(next.Doc), "访客的最新内容") {
		t.Fatal("room rotation lost changes or retained old Yjs state")
	}
	node.call(t, "POST", "live/internal", next.action("commit", 0, liveDoc("删除前的更新")), 200)
	owner.call(t, "DELETE", "pages/"+parent, nil, 200)
	node.call(t, "POST", "live/internal", next.action("check", 1, nil), 403)
	owner.call(t, "POST", "pages/"+parent+"/restore", nil, 200)
	guest.call(t, "POST", "share/live", nil, 404)
	if latest := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200)); latest.Live || latest.Version != 3 || !strings.Contains(string(latest.Doc), "删除前的更新") {
		t.Fatal("restore re-enabled a link or lost dirty edits")
	}
	guest.token = grantLink(t, owner, id, "write")
	editor = node.connect(t, owner.call(t, "POST", path+"/live", nil, 200))
	if _, err := a.db.Exec(t.Context(), "UPDATE auth_sessions SET expires_at=now() WHERE token_hash=$1", sessionDigest(owner.cookie.Value)); err != nil {
		t.Fatal(err)
	}
	node.call(t, "POST", "live/internal", editor.action("check", 0, nil), 403)
	if _, err := a.db.Exec(t.Context(), "UPDATE auth_sessions SET expires_at=now()+interval '10 minutes' WHERE token_hash=$1", sessionDigest(owner.cookie.Value)); err != nil {
		t.Fatal(err)
	}
	editor = node.connect(t, owner.call(t, "POST", path+"/live", nil, 200))
	guest.call(t, "POST", "logout", nil, 204)
	node.call(t, "POST", "live/internal", editor.action("check", 0, nil), 403)
	node.call(t, "POST", "live/internal", editor.action("commit", 0, liveDoc("登出后的修改")), 403)
}

func TestLiveAtomicCommitCheckpointAndRestore(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	id := owner.create(t, "多人文档", nil)
	path := "pages/" + id
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	visitor := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	editor := node.connect(t, owner.call(t, "POST", path+"/live", nil, 200))
	invalid := M{"type": "doc", "content": []M{{"type": "paragraph", "attrs": M{"id": uuid.NewString(), "style": "display:none"}}}}
	for _, doc := range []any{invalid, json.RawMessage(defaultDoc)} {
		node.call(t, "POST", "live/internal", visitor.action("commit", 0, doc), 400)
	}

	// A guest cannot add an owner's unrelated attachment. A newly linked
	// asset is visible immediately, then inaccessible as soon as removed.
	payload := "文件内容"
	hash := sessionDigest(payload)
	file := assetPath(a.assetDir, hash)
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(payload), 0600); err != nil {
		t.Fatal(err)
	}
	var asset string
	if err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
        SELECT owner_id,'文件','text/plain',$2,$3 FROM pages WHERE id=$1 RETURNING id`, id, len(payload), hash).Scan(&asset); err != nil {
		t.Fatal(err)
	}
	doc := M{"type": "doc", "content": []M{{"type": "attachment", "attrs": M{"id": uuid.NewString(), "assetId": asset}}}}
	node.call(t, "POST", "live/internal", visitor.action("commit", 0, doc), 403)
	node.call(t, "POST", "live/internal", editor.action("commit", 0, doc), 200)
	guest.call(t, "GET", "share/assets/"+asset, nil, 200)
	node.call(t, "POST", "live/internal", visitor.action("commit", 1, doc), 200)
	node.call(t, "POST", "live/internal", visitor.action("commit", 2, liveDoc("已删除附件")), 200)
	guest.call(t, "GET", "share/assets/"+asset, nil, 404)
	node.call(t, "POST", "live/internal", visitor.action("commit", 3, doc), 403)

	// Two callbacks based on the same Yjs state can never both win.
	responses := make(chan int, 2)
	for i := range 2 {
		go func() {
			responses <- node.request("POST", "live/internal", editor.action("commit", 3, liveDoc([]string{"竞争甲", "竞争乙"}[i]))).Code
		}()
	}
	first, second := <-responses, <-responses
	if first != 200 && second != 200 || first != 409 && second != 409 {
		t.Fatal("wanted exactly one CAS winner", first, second)
	}
	node.call(t, "POST", "live/internal", editor.action("checkpoint", 3, nil), 409)
	reconnect := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	if !reconnect.Dirty || reconnect.State != "AQID" || reconnect.Seq != 4 || reconnect.Version != 1 || !strings.Contains(string(reconnect.Doc), "竞争") {
		t.Fatal("snapshot and sequence diverged")
	}
	snapshot := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200))
	if !snapshot.Live || !strings.Contains(string(snapshot.Doc), "竞争") {
		t.Fatal("pending doc invisible")
	}
	body := M{"baseVersion": 1, "baseInstanceId": snapshot.InstanceID, "doc": liveDoc("旧客户端写入"), "key": "legacy"}
	for _, blocked := range [][]byte{guest.call(t, "PUT", "share/content", body, 409), owner.call(t, "PUT", path+"/content", body, 409)} {
		latest := parsePageResult[pageSnapshot](t, blocked)
		if !latest.Live || !strings.Contains(string(latest.Doc), "竞争") {
			t.Fatal("legacy conflict served stale version")
		}
	}
	for range 2 {
		got := parsePageResult[liveJoin](t, node.call(t, "POST", "live/internal", editor.action("checkpoint", 4, nil), 200))
		if got.Version != 2 || got.Seq != 4 {
			t.Fatal("checkpoint should be idempotent")
		}
	}
	node.call(t, "POST", "live/internal", visitor.action("commit", 4, liveDoc("恢复前内容")), 200)
	body["baseVersion"] = 2
	restored := parsePageResult[liveJoin](t, owner.call(t, "POST", path+"/history/1/restore", body, 200))
	if restored.Version != 4 {
		t.Fatal("pending edit was not preserved before restore")
	}
	for _, join := range []liveJoin{editor, visitor} {
		node.call(t, "POST", "live/internal", join.action("check", 5, nil), 403)
	}
	history := parsePageResult[[]versionSummary](t, owner.call(t, "GET", path+"/history", nil, 200))
	if len(history) != 4 || history[0].Guest || !history[1].Guest || !history[2].Guest {
		t.Fatal("lost guest contribution", history)
	}
	fresh := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	if fresh.Version != 4 || fresh.Seq != 0 || fresh.Room == visitor.Room || fresh.State != "" || strings.Contains(string(fresh.Doc), "恢复前内容") {
		t.Fatal("restore retained stale state")
	}
	owner.call(t, "POST", path+"/history/1/restore", body, 200)
	node.call(t, "POST", "live/internal", fresh.action("check", 0, nil), 200)
	node.call(t, "POST", "live/internal", fresh.action("commit", 0, liveDoc("撤销前修改")), 200)
	owner.call(t, "DELETE", path+"/share", nil, 200)
	node.call(t, "POST", "live/internal", fresh.action("commit", 1, liveDoc("撤销后修改")), 403)
	after := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200))
	if after.Live || after.Version != 5 || !strings.Contains(string(after.Doc), "撤销前修改") {
		t.Fatal("revocation lost pending changes")
	}
	body["baseVersion"] = 5
	body["key"] = "standalone"
	owner.call(t, "PUT", path+"/content", body, 200)
}

func TestLiveRecoveryAndBackup(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	ctx := t.Context()
	id := owner.create(t, "恢复测试", nil)
	path := "pages/" + id
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	visitor := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	node.call(t, "POST", "live/internal", visitor.action("commit", 0, liveDoc("中断前内容")), 200)
	recoverRooms := func() {
		t.Helper()
		if err := a.maintenance(ctx, func(tx pgx.Tx) error { return a.recoverLive(ctx, tx) }); err != nil {
			t.Fatal(err)
		}
	}
	recoverRooms()
	current := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	if current.Dirty || current.Version != 2 || current.Seq != 1 || current.Room != visitor.Room || current.State != "AQID" || !strings.Contains(string(current.Doc), "中断前内容") {
		t.Fatal("restart lost collaborative edits")
	}
	node.call(t, "POST", "live/internal", current.action("commit", 1, liveDoc("备份前内容")), 200)
	t.Run("backup", func(t *testing.T) {
		for _, tool := range []string{"pg_dump", "pg_restore"} {
			if _, err := exec.LookPath(tool); err != nil {
				t.Skip("install PostgreSQL client tools")
			}
		}
		backupSQL(t, a, `UPDATE backup_settings SET enabled=true,scheduled_time='00:00'`)
		pkg, err := a.runDueBackup(ctx)
		if err != nil || pkg == "" {
			t.Fatal("backup failed", err)
		}
		target := testEmptyApp(t)
		target.backupDir = a.backupDir
		target.live = a.live
		if err = target.backupCommand(ctx, []string{"restore", pkg}); err != nil {
			t.Fatal(err)
		}
		var valid bool
		err = target.db.QueryRow(ctx, `SELECT p.head_version=3 AND v.guest AND v.doc::text LIKE '%备份前内容%'
            AND NOT EXISTS(SELECT FROM live_documents)
            FROM pages p JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
            WHERE p.id=$1`, id).Scan(&valid)
		if err != nil || !valid {
			t.Fatal("backup restore lost edits or retained Yjs state", err)
		}
		previous := shareClient{api: target.routes(nil), token: guest.token}
		previous.call(t, "GET", "share", nil, 404)
	})
	a.live = nil
	recoverRooms()
	latest := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200))
	if latest.Version != 3 || latest.Live || !strings.Contains(string(latest.Doc), "备份前内容") {
		t.Fatal("standalone restart discarded edits")
	}
	guest = shareClient{api: a.routes(nil), token: guest.token}
	guest.call(t, "POST", "share/live", nil, 404)
	guest.call(t, "PUT", "share/content", M{"baseVersion": 3, "baseInstanceId": latest.InstanceID, "key": "offline", "doc": liveDoc("恢复普通模式")}, 200)
}

// Hold the page lock as a history restore would. The link stays writable
// and the new room also starts at seq=0, so a stale commit must still fail.
func TestLiveQueuedCommitRechecksGeneration(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	id := owner.create(t, "切换版本", nil)
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	before := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	ctx := t.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT id FROM pages WHERE id=$1 FOR UPDATE", id); err != nil {
		t.Fatal(err)
	}
	if _, err = retireRooms(ctx, tx, []string{id}); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, "INSERT INTO live_documents(page_id) VALUES ($1)", id); err != nil {
		t.Fatal(err)
	}
	done := make(chan int, 1)
	go func() {
		done <- node.request("POST", "live/internal", before.action("commit", 0, liveDoc("旧连接"))).Code
	}()
	waitForQueuedSave(t, a, tx.Conn().PgConn().PID())
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if got := <-done; got != 403 {
		t.Fatal("old generation accepted", got)
	}
	after := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	if after.Room == before.Room || after.Dirty || after.Seq != 0 {
		t.Fatal("new room was overwritten")
	}
}
