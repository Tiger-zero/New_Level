package server

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestStaticEncodings(t *testing.T) {
	const js = "/assets/pdf.worker.min-B_9z-_12.mjs"
	const css = "/assets/index-12345678.css"
	plain := []byte("const text = '测试'")
	var packed bytes.Buffer
	zw := gzip.NewWriter(&packed)
	if _, err := zw.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	fs := fstest.MapFS{js[1:] + ".gz": {Data: packed.Bytes()}}
	mutable := []string{"/index.html", "/manifest.json", "/sw.js", "/assets/ocr/worker.min.js", "/assets/ocr/eng.traineddata.gz", "/assets/nohash.js"}
	for _, p := range append(mutable, js, css) {
		fs[p[1:]] = &fstest.MapFile{Data: plain}
	}
	handler := (&App{}).routes(fs)
	read := func(method, path, encoding, byteRange string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, nil)
		req.Header.Set("Accept-Encoding", encoding)
		if byteRange != "" {
			req.Header.Set("Range", byteRange)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s %s: %d instead of %d", method, path, encoding, w.Code, want)
		}
		return w
	}
	for _, encoding := range []string{"gzip", "br, GZip; Q=0.8", "*", "gzip, *;q=0"} {
		w := read("GET", js, encoding, "", 200)
		if w.Header().Get("Content-Encoding") != "gzip" || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/javascript") ||
			!strings.Contains(w.Header().Get("Cache-Control"), "immutable") || w.Header().Get("Vary") != "Accept-Encoding" {
			t.Fatal(w.Header())
		}
		z, err := gzip.NewReader(w.Body)
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(z)
		z.Close()
		if err != nil || !bytes.Equal(got, plain) {
			t.Fatalf("bad response %s %v", got, err)
		}
	}
	for _, encoding := range []string{"", "br", "gzip;q=0, *", "gzip;q=0.1, identity;q=0.9", "gzip;q=bogus"} {
		w := read("GET", js, encoding, "", 200)
		if w.Header().Get("Content-Encoding") != "" || !bytes.Equal(w.Body.Bytes(), plain) || w.Header().Get("Vary") != "Accept-Encoding" {
			t.Fatalf("bad identity %q %v", encoding, w.Header())
		}
	}
	if w := read("HEAD", js, "gzip", "", 200); w.Body.Len() != 0 || w.Header().Get("Content-Encoding") != "gzip" {
		t.Fatal(w.Header())
	}
	if w := read("GET", js, "gzip", "bytes=0-4", 206); w.Body.String() != "const" {
		t.Fatal(w.Body)
	}
	if w := read("GET", css, "gzip", "", 200); !strings.HasPrefix(w.Header().Get("Content-Type"), "text/css") || !bytes.Equal(w.Body.Bytes(), plain) {
		t.Fatal(w.Header())
	}
	read("GET", css, "gzip, identity;q=0", "", 406)
	read("GET", js, "*;q=0", "", 406)
	read("GET", js+".gz", "gzip", "", 404)
	for _, p := range append(mutable, "/share") {
		w := read("GET", p, "gzip", "", 200)
		if strings.Contains(w.Header().Get("Cache-Control"), "immutable") || w.Header().Get("Content-Encoding") != "" {
			t.Fatalf("unexpected cache policy for %s: %v", p, w.Header())
		}
	}
}
