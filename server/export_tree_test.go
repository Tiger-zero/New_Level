package server

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestExportTree(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	const path = "export/tree"
	req := httptest.NewRequest("POST", "/api/"+path, nil)
	w := httptest.NewRecorder()
	c.mux.ServeHTTP(w, req)
	if w.Code != 401 {
		t.Fatal(w.Code)
	}

	root := c.create(t, "首页", nil)
	child := c.create(t, "同名", root)
	foreign := other.create(t, "他人页面", nil)
	const data = "静态资源"
	sha := fmt.Sprintf("%x", sha256.Sum256([]byte(data)))
	var asset string
	err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
		SELECT user_id,'../../unsafe','image/png',$1,$2 FROM auth_sessions WHERE token_hash=$3 RETURNING id`,
		len(data), sha, sessionDigest(c.cookie.Value)).Scan(&asset)
	if err != nil {
		t.Fatal(err)
	}
	file := assetPath(a.assetDir, sha)
	if err = os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(file, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}

	first := M{"id": root, "html": `<a href="` + child + `.html">页面</a>`}
	second := M{"id": child, "html": `<img src="../assets/` + asset + `"><a href="../assets/` + asset + `">图片</a>`}
	body := M{"index": "首页", "pages": []M{first, second}, "assets": []string{asset}}
	result := c.request("POST", path, body)
	if result.Code != 200 || result.Header().Get("Content-Type") != "application/zip" ||
		result.Header().Get("Content-Length") != strconv.Itoa(result.Body.Len()) ||
		result.Header().Get("X-Archive-Size") != strconv.Itoa(result.Body.Len()) ||
		!strings.HasPrefix(result.Header().Get("Content-Disposition"), "attachment;") {
		t.Fatalf("invalid download %d %v", result.Code, result.Header())
	}
	z, err := zip.NewReader(bytes.NewReader(result.Body.Bytes()), int64(result.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"index.html":               "首页",
		"pages/" + root + ".html":  first["html"].(string),
		"pages/" + child + ".html": strings.ReplaceAll(second["html"].(string), asset, asset+".png"),
		"assets/" + asset + ".png": data,
	}
	for _, entry := range z.File {
		reader, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		value, err := io.ReadAll(reader)
		reader.Close()
		expected, ok := want[entry.Name]
		if err != nil || !ok || entry.Method != zip.Store || string(value) != expected {
			t.Fatalf("unexpected %q %s %v", entry.Name, value, err)
		}
		delete(want, entry.Name)
	}
	if len(want) > 0 {
		t.Fatal(want)
	}

	c.call(t, "POST", path, M{"index": "x", "pages": []M{first}}, 200)
	c.call(t, "POST", path, M{"index": "x", "pages": []M{first, first}}, 404)
	c.call(t, "POST", path, M{"index": "x", "pages": []M{{"id": "../x", "html": "x"}}}, 400)
	c.call(t, "POST", path, M{"index": "x", "pages": make([]M, 101)}, 400)
	c.call(t, "POST", path, M{"index": "x", "pages": []M{first}, "assets": make([]string, 501)}, 400)
	c.call(t, "POST", path, M{"index": "x", "pages": []M{first}, "assets": []string{asset, asset}}, 404)
	other.call(t, "POST", path, body, 404)
	other.call(t, "POST", path, M{"index": "x", "pages": []M{{"id": foreign, "html": "x"}}, "assets": []string{asset}}, 404)

	if _, err = a.db.Exec(t.Context(), "UPDATE assets SET size=$1", maxTreePackage); err != nil {
		t.Fatal(err)
	}
	c.call(t, "POST", path, body, 413)
	if _, err = a.db.Exec(t.Context(), "UPDATE assets SET size=$1", len(data)); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(file, []byte("损坏文件"), 0600); err != nil {
		t.Fatal(err)
	}
	func() {
		defer func() {
			if got := recover(); got != http.ErrAbortHandler {
				t.Fatalf("corrupt stream must abort, got %v", got)
			}
		}()
		c.request("POST", path, body)
	}()
	if err = os.Remove(file); err != nil {
		t.Fatal(err)
	}
	c.call(t, "POST", path, body, 500)
	c.call(t, "DELETE", "pages/"+child, nil, 200)
	c.call(t, "POST", path, body, 404)
}
