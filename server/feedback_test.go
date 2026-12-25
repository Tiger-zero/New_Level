package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestSharedFeedback(t *testing.T) {
	a := testApp(t)
	owner, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerShares(owner.mux)
	a.registerShares(other.mux)
	page := owner.create(t, "报名", nil)
	path := "pages/" + page + "/"
	shared := a.routes(nil)
	var token string
	guest := func(method, route string, data M, status int) string {
		t.Helper()
		buf, _ := json.Marshal(data)
		req := httptest.NewRequest(method, "/api/share/"+route, bytes.NewReader(buf))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		req.AddCookie(owner.cookie)
		w := httptest.NewRecorder()
		shared.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s %s: got %d expected %d: %s", method, route, w.Code, status, w.Body)
		}
		return w.Body.String()
	}
	grant := func(mode string) string {
		return grantLink(t, owner, page, mode)
	}
	fields := M{"fields": []string{"名字", "备注"}}
	owner.call(t, "PUT", path+"form", M{"fields": []string{"重名", " 重名 "}}, 400)
	owner.call(t, "PUT", path+"form", fields, 200)
	owner.call(t, "PUT", path+"form", fields, 409)
	other.call(t, "PUT", path+"form", fields, 404)
	other.call(t, "GET", path+"feedback", nil, 404)
	commentData := M{"body": "具体时间？", "quote": "报名", "key": uuid.NewString()}
	answer := M{"revision": uuid.NewString(), "answers": []string{"隐私内容", "备注内容"}, "key": uuid.NewString()}
	token = grant("read")
	guest("GET", "feedback", nil, 403)
	guest("POST", "comments", commentData, 403)
	guest("POST", "responses", answer, 403)
	token = grant("write")
	data := parsePageResult[M](t, []byte(guest("GET", "feedback", nil, 200)))
	guest("POST", "responses", answer, 409)
	answer["revision"] = data["revision"]
	for range 2 {
		guest("POST", "responses", answer, 200)
		guest("POST", "comments", commentData, 200)
	}
	guest("POST", "comments", M{"key": uuid.NewString(), "body": " "}, 400)
	guest("POST", "responses", M{"key": uuid.NewString(), "revision": data["revision"], "answers": []string{"名字"}}, 409)
	raw := guest("GET", "feedback", nil, 200)
	if strings.Contains(raw, "隐私内容") || strings.Count(raw, "具体时间") != 1 {
		t.Fatal(raw)
	}
	data = parsePageResult[M](t, []byte(raw))
	row := data["comments"].([]any)[0].(M)
	if row["guest"] != true {
		t.Fatal(row)
	}
	cid := row["id"].(string)
	other.call(t, "PATCH", path+"comments/"+cid, M{"resolved": true}, 404)
	owner.call(t, "PATCH", path+"comments/"+cid, M{"resolved": true}, 200)
	generation := parsePageResult[M](t, owner.call(t, "GET", path+"feedback", nil, 200))["generation"]
	owner.call(t, "POST", path+"comments", M{"key": uuid.NewString(), "body": "周六", "generation": generation}, 200)
	if body := guest("GET", "feedback", nil, 200); !strings.Contains(body, "周六") || !strings.Contains(body, `"resolved":true`) {
		t.Fatal(body)
	}
	if body := string(other.call(t, "GET", path+"responses", nil, 200)); strings.Contains(body, "隐私内容") {
		t.Fatal(body)
	}
	if body := string(owner.call(t, "GET", path+"responses", nil, 200)); strings.Count(body, "隐私内容") != 1 {
		t.Fatal(body)
	}
	owner.call(t, "PUT", path+"form", M{"revision": data["revision"], "fields": []string{}}, 200)
	answer["key"] = uuid.NewString()
	guest("POST", "responses", answer, 409)
	next := grant("write")
	guest("GET", "feedback", nil, 404)
	token = next
	owner.call(t, "POST", path+"comments", M{"key": uuid.NewString(), "body": "发给上一组", "generation": generation}, 409)
	if body := guest("GET", "feedback", nil, 200); strings.Contains(body, "周六") || strings.Contains(body, "具体时间") {
		t.Fatal(body)
	}
	if body := string(owner.call(t, "GET", path+"feedback", nil, 200)); !strings.Contains(body, "具体时间") {
		t.Fatal(body)
	}
	owner.call(t, "DELETE", path+"share", nil, 200)
	guest("POST", "comments", commentData, 404)
	guest("POST", "responses", answer, 404)
	if body := string(owner.call(t, "GET", path+"responses", nil, 200)); !strings.Contains(body, "隐私内容") {
		t.Fatal(body)
	}
}
