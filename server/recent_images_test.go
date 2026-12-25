package server

import (
	"net/http/httptest"
	"testing"
)

func TestRecentImages(t *testing.T) {
	a := testApp(t)
	owner, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerAssets(owner.mux)
	a.registerAssets(other.mux)
	w := httptest.NewRecorder()
	owner.mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/assets/images", nil))
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	for _, c := range []pagesClient{owner, other} {
		if _, err := a.db.Exec(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256,used_at)
			SELECT user_id,name,mime,123,repeat('a',64),now()-age
			FROM auth_sessions CROSS JOIN (VALUES ('new','image/png',interval '1 hour'),
			 ('file','application/pdf',interval '0'),('old','image/jpeg',interval '2 hours')) v(name,mime,age)
			WHERE token_hash=$1`, sessionDigest(c.cookie.Value)); err != nil {
			t.Fatal(err)
		}
	}
	list := func(c pagesClient) []map[string]string {
		return parsePageResult[[]map[string]string](t, c.call(t, "GET", "assets/images", nil, 200))
	}
	recent := list(owner)
	if len(recent) != 2 || recent[0]["name"] != "new" || recent[1]["name"] != "old" || recent[0]["id"] == list(other)[0]["id"] {
		t.Fatal(recent)
	}
	id := recent[1]["id"]
	body := M{"title": "再次插入", "doc": M{"type": "doc", "content": []M{
		{"type": "image", "attrs": M{"src": "/api/assets/" + id, "assetId": id}},
	}}}
	owner.call(t, "POST", "pages", body, 201)
	owner.call(t, "POST", "pages", body, 201)
	if got := list(owner); len(got) != 2 || got[0]["id"] != id {
		t.Fatal(got)
	}
}
