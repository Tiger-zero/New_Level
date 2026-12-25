package server

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/google/uuid"
)

func TestFirstAdminAndSessions(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	a.origin = "https://docs.example.com"
	web := fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<title>Thinkflow</title>")}}
	mux := a.routes(web)
	for _, path := range []string{"/", "/p/" + uuid.NewString()} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 200 || !strings.Contains(w.Body.String(), "Thinkflow") {
			t.Fatal(path, w.Code)
		}
	}
	send := func(method, path string, body any, cookie *http.Cookie, origin string) *httptest.ResponseRecorder {
		b, _ := json.Marshal(body)
		r := httptest.NewRequest(method, "/api/"+path, bytes.NewReader(b))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", origin)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
	expect := func(w *httptest.ResponseRecorder, status int) {
		t.Helper()
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("expected %d, got %d, %s", status, w.Code, w.Body.String())
		}
	}
	code := uuid.NewString()
	t.Setenv("ADMIN_SETUP_TOKEN", code)
	if err := a.initializeSetup(ctx); err != nil {
		t.Fatal(err)
	}
	account := M{"username": "站点管理员", "password": uuid.NewString()}
	setup := func(token string) *httptest.ResponseRecorder {
		c := M{"username": account["username"], "password": account["password"], "token": token}
		return send("POST", "setup", c, nil, a.origin)
	}
	expect(send("GET", "me", nil, nil, a.origin), 401)
	expect(send("POST", "setup", account, nil, "https://example.org"), 403)
	expect(setup("invalid"), 403)
	expect(send("POST", "setup", M{"username": "bob", "password": "123", "token": code}, nil, a.origin), 400)
	expect(send("POST", "setup", M{"fromCLI": true}, nil, a.origin), 403)
	newer := uuid.NewString()
	t.Setenv("ADMIN_SETUP_TOKEN", newer)
	if err := a.initializeSetup(ctx); err != nil {
		t.Fatal(err)
	}
	expect(setup(code), 403)
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { results <- setup(newer) }()
	}
	w1, w2 := <-results, <-results
	if w1.Code == 409 {
		w1, w2 = w2, w1
	}
	expect(w1, 201)
	expect(w2, 409)
	if len(w1.Result().Cookies()) > 0 {
		t.Fatal("automatic cookie issued by setup")
	}
	if err := a.createAdmin(ctx, credentials{Username: "second", Password: uuid.NewString()}, true); err == nil {
		t.Fatal("duplicate admin")
	}
	expect(send("POST", "login", M{"username": account["username"], "password": "invalid"}, nil, a.origin), 401)
	login := send("POST", "login", account, nil, a.origin)
	expect(login, 200)
	cookie := login.Result().Cookies()[0]
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode {
		t.Fatal("unexpected session cookie policy")
	}
	expect(send("GET", "me", nil, cookie, a.origin), 200)
	expect(send("POST", "logout", nil, cookie, a.origin), 204)
	expect(send("GET", "me", nil, cookie, a.origin), 401)
	for range 4 {
		expect(setup(newer), 409)
	}
	expect(setup(newer), 429)
	if _, err := a.db.Exec(ctx, "DELETE FROM users"); err != nil {
		t.Fatal(err)
	}
	if err := a.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.initializeSetup(ctx); err != nil {
		t.Fatal(err)
	}
	w := send("GET", "setup", nil, nil, a.origin)
	expect(w, 200)
	if w.Body.String() != `{"required":false}` {
		t.Fatal("setup reopened")
	}
}

func TestRejectLegacyDB(t *testing.T) {
	a := testEmptyApp(t)
	if _, err := a.db.Exec(t.Context(), "CREATE TABLE schema_migrations(name text PRIMARY KEY);INSERT INTO schema_migrations VALUES('001_core.sql')"); err != nil {
		t.Fatal(err)
	}
	if err := a.migrate(t.Context()); err == nil || !strings.Contains(err.Error(), "旧版数据库") {
		t.Fatalf("expected legacy guard: %v", err)
	}
	var count int
	if err := a.db.QueryRow(t.Context(), "SELECT count(*) FROM schema_migrations").Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
}

func TestAssetUploadLimitsAndPrivacy(t *testing.T) {
	a := testApp(t)
	a.maxUpload = 6
	mux := a.routes(nil)
	first, other := newPagesClient(t, a), newPagesClient(t, a)
	put := func(data string) *httptest.ResponseRecorder {
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		part, err := form.CreateFormFile("file", "../记录.txt")
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(part, data)
		form.Close()
		r := httptest.NewRequest("POST", "/api/assets", &body)
		r.AddCookie(first.cookie)
		r.Header.Set("Content-Type", form.FormDataContentType())
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
	if got := put("1234567"); got.Code != 413 {
		t.Fatal(got.Code)
	}
	file := put("记录")
	var asset struct{ ID, Name string }
	if file.Code != 201 || json.Unmarshal(file.Body.Bytes(), &asset) != nil || asset.Name != "记录.txt" {
		t.Fatal(file.Code, file.Body.String())
	}
	get := func(cookie *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/api/assets/"+asset.ID, nil)
		r.AddCookie(cookie)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
	if w := get(first.cookie); w.Code != 200 || w.Body.String() != "记录" || !strings.HasPrefix(w.Header().Get("Content-Disposition"), "attachment;") {
		t.Fatal(w.Code)
	}
	if w := get(other.cookie); w.Code != 404 {
		t.Fatal("cross-account asset access", w.Code)
	}
}
