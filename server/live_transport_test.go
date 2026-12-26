package server

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestLiveCompactJoinAndCompressedCommit(t *testing.T) {
	_, owner, node, _ := liveApp(t)
	id := owner.create(t, "压缩协作", nil)
	grantLink(t, owner, id, "write")
	join := func() M {
		ticket := parsePageResult[M](t, owner.call(t, "POST", "pages/"+id+"/live", nil, 200))
		ticket["action"] = "join"
		ticket["stateOnly"] = true
		result := parsePageResult[M](t, node.call(t, "POST", "live/internal", ticket, 200))
		result["room"] = ticket["room"]
		return result
	}
	first := join()
	if first["doc"] == nil || first["gzip"] != true {
		t.Fatal("missing seed or compression capability")
	}
	var body bytes.Buffer
	zw := gzip.NewWriter(&body)
	if err := json.NewEncoder(zw).Encode(M{"action": "commit", "ticket": first["permit"], "room": first["room"], "seq": 0, "state": "AQID", "doc": liveDoc("已压缩")}); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	send := func(token, encoding string, data []byte, status int) {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/live/internal", bytes.NewReader(data))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Content-Encoding", encoding)
		w := httptest.NewRecorder()
		node.api.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("status %d, want %d: %s", w.Code, status, w.Body)
		}
	}
	send("invalid", "gzip", []byte("invalid"), 403)
	send(node.token, "gzip", []byte("invalid"), 400)
	send(node.token, "br", body.Bytes(), 415)
	send(node.token, "gzip", body.Bytes(), 200)
	second := join()
	if _, present := second["doc"]; present || second["state"] != "AQID" || second["dirty"] != true {
		t.Fatal("unexpected compact snapshot")
	}
	legacy := node.connect(t, owner.call(t, "POST", "pages/"+id+"/live", nil, 200))
	if !bytes.Contains(legacy.Doc, []byte("已压缩")) {
		t.Fatal("legacy client lost the full document")
	}
}
