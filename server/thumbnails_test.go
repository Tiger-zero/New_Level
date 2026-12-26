package server

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"mime/multipart"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestGalleryThumbnailAndLiveVersionAssets(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	a.registerAssets(owner.mux)
	id := owner.create(t, "缩略图", nil)
	img := image.NewRGBA(image.Rect(0, 0, 1200, 800))
	for i := range img.Pix {
		img.Pix[i] = byte(i / 7)
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	hash := sessionDigest(buf.String())
	file := assetPath(a.assetDir, hash)
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, buf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	var asset string
	if err := a.db.QueryRow(t.Context(), `INSERT INTO assets(owner_id,name,mime,size,sha256)
 SELECT owner_id,'封面.jpg','image/jpeg',$2,$3 FROM pages WHERE id=$1 RETURNING id`, id, buf.Len(), hash).Scan(&asset); err != nil {
		t.Fatal(err)
	}
	path := "assets/" + asset
	thumb := path + "?thumbnail=1"
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	guest.call(t, "GET", "share/"+thumb, nil, 404)
	editor := node.connect(t, owner.call(t, "POST", "pages/"+id+"/live", nil, 200))
	doc := M{"type": "doc", "content": []M{{"type": "image", "attrs": M{"id": uuid.NewString(), "assetId": asset, "src": "/api/" + path}}}}
	node.call(t, "POST", "live/internal", editor.action("commit", 0, doc), 200)
	node.call(t, "POST", "live/internal", editor.action("checkpoint", 1, nil), 200)
	var used bool
	if err := a.db.QueryRow(t.Context(), `SELECT a.used_at IS NOT NULL FROM version_assets v JOIN assets a ON v.asset_id=a.id
 WHERE v.page_id=$1 AND v.asset_id=$2 AND v.version=2`, id, asset).Scan(&used); err != nil || !used {
		t.Fatal("missing asset usage after checkpoint", err)
	}
	small := guest.call(t, "GET", "share/"+thumb, nil, 200)
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(small))
	if err != nil || cfg.Width != 320 || cfg.Height != 213 || len(small) >= buf.Len() {
		t.Fatal("invalid thumbnail", cfg, err)
	}
	if !bytes.Equal(small, owner.call(t, "GET", thumb, nil, 200)) || !bytes.Equal(buf.Bytes(), owner.call(t, "GET", path, nil, 200)) {
		t.Fatal("original or cached thumbnail changed")
	}
	t.Logf("JPEG bytes: %d -> %d", buf.Len(), len(small))
	owner.call(t, "DELETE", "pages/"+id+"/share", nil, 200)
	guest.call(t, "GET", "share/"+thumb, nil, 404)
	if err := os.Rename(file, file+".moved"); err != nil {
		t.Fatal(err)
	}
	if owner.request("GET", thumb, nil).Code == 200 {
		t.Fatal("cache concealed missing original")
	}
}

// Only container boundaries are read. A metadata block can move EXIF or
// animation markers past the initial 64 KiB of an otherwise ordinary image.
func TestThumbnailLateMetadata(t *testing.T) {
	for _, test := range []struct {
		kind       string
		start, end []byte
		safe       bool
	}{
		{"png", []byte{0, 1, 0, 0, 't', 'E', 'X', 't'}, []byte("....acTL"), false},
		{"png", []byte{0, 1, 0, 0, 'I', 'D', 'A', 'T'}, []byte("....eXIf"), false},
		{"png", []byte{0, 1, 0, 0, 'I', 'D', 'A', 'T'}, []byte("....IEND"), true},
		{"jpeg", []byte{0xff, 0xe2, 0xff, 0xff}, []byte{0xff, 0xe1, 0, 8, 0, 0, 0, 0}, false},
		{"jpeg", []byte{0xff, 0xe2, 0xff, 0xff}, []byte{0xff, 0xda, 0, 8, 0, 0, 0, 0}, true},
	} {
		pos, end := 8, 8+12+65536
		if test.kind == "jpeg" {
			pos, end = 2, 2+2+65535
		}
		data := make([]byte, end+8)
		copy(data[pos:], test.start)
		copy(data[end:], test.end)
		if staticImage(bytes.NewReader(data), test.kind) != test.safe || staticImage(bytes.NewReader(data[:end]), test.kind) {
			t.Errorf("metadata check %s %x", test.kind, test.end)
		}
	}
}

func TestThumbnailBusyCache(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "*.jpg")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err = jpeg.Encode(f, image.NewRGBA(image.Rect(0, 0, 640, 640)), nil); err != nil {
		t.Fatal(err)
	}
	n, err := f.Seek(0, 2)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	var c thumbnailCache
	hit := c.get(ctx, f, "ready", "image/jpeg", n)
	if len(hit) == 0 {
		t.Fatal("missing initial thumbnail")
	}
	// Hold all slots until the cold request is queued. Neither a warm hit
	// nor a cancelled waiter on the same key should need a free slot.
	if err = c.slots.Acquire(ctx, c.capacity); err != nil {
		t.Fatal(err)
	}
	blocked, cancel := context.WithCancel(ctx)
	defer cancel()
	out := make(chan []byte, 1)
	go func() { out <- c.get(blocked, f, "cold", "image/jpeg", n) }()
	limit, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	for {
		c.mu.Lock()
		waiting := c.pending["image/jpegcold"] != nil
		c.mu.Unlock()
		if waiting {
			break
		}
		if limit.Err() != nil {
			t.Fatal("not queued")
		}
		time.Sleep(time.Millisecond)
	}
	if !bytes.Equal(c.get(limit, f, "ready", "image/jpeg", n), hit) {
		t.Fatal("hit waited for a decode slot")
	}
	wait, release := context.WithTimeout(ctx, 10*time.Millisecond)
	defer release()
	if c.get(wait, f, "cold", "image/jpeg", n) != nil || wait.Err() == nil {
		t.Fatal("waiter did not honor cancellation")
	}
	cancel()
	if <-out != nil {
		t.Fatal("cancelled decode returned data")
	}
	c.slots.Release(c.capacity)
	if !bytes.Equal(c.get(limit, f, "cold", "image/jpeg", n), hit) || len(c.order) != 2 {
		t.Fatal("retry failed after cancellation")
	}
}

func TestThumbnailPixelBudget(t *testing.T) {
	for capacity := int64(1); capacity <= 4; capacity++ {
		s, m, l := thumbnailWeight(4_000_000, capacity), thumbnailWeight(8_000_000, capacity), thumbnailWeight(16_000_000, capacity)
		if s != 1 || m < 1 || l != capacity || capacity/m > 2 || thumbnailWeight(4_000_001, capacity) != m || thumbnailWeight(8_000_001, capacity) != l {
			t.Fatal("invalid weights", capacity, s, m, l)
		}
		for medium := int64(0); medium <= capacity/m; medium++ {
			small := (capacity - medium*m) / s
			if small*4+medium*8 > 16 {
				t.Fatal("exceeded 16 MP", capacity, small, medium)
			}
		}
	}
}

func TestThumbnailPreheatLimits(t *testing.T) {
	// Simulate an active queue head so admission and duplicate checks are deterministic.
	q := thumbnailCache{queue: []thumbnailJob{{sha: "0", kind: "image/jpeg"}}}
	q.preheat("", "0", "image/jpeg", 500)
	q.preheat("", "1", "image/jpeg", 4<<20+1)
	q.preheat("", "2", "image/gif", 500)
	if len(q.queue) != 1 {
		t.Fatal("queued duplicate or unsupported image")
	}
	for _, k := range []string{"a", "b", "c", "d", "e"} {
		q.preheat("", k, "image/png", 500)
	}
	if len(q.queue) != 4 {
		t.Fatal("unbounded queue")
	}
	f, err := os.CreateTemp(t.TempDir(), "large.jpg")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err = jpeg.Encode(f, image.NewGray(image.Rect(0, 0, 2001, 2000)), nil); err != nil {
		t.Fatal(err)
	}
	n, err := f.Seek(0, 2)
	if err != nil {
		t.Fatal(err)
	}
	var c thumbnailCache
	if c.load(t.Context(), f, "large", "image/jpeg", n, true) != nil || len(c.items) != 0 {
		t.Fatal("background processed an image over 4 MP or poisoned a future request")
	}
	if len(c.get(t.Context(), f, "large", "image/jpeg", n)) == 0 {
		t.Fatal("explicit request could not convert skipped image")
	}
}

func TestThumbnailAfterUpload(t *testing.T) {
	a := testApp(t)
	mux := a.routes(nil)
	owner, other := newPagesClient(t, a), newPagesClient(t, a)
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	part, err := form.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="file"; filename="cover.jpg"`},
		"Content-Type":        {"image/jpeg"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var original bytes.Buffer
	if err = jpeg.Encode(&original, image.NewGray(image.Rect(0, 0, 1280, 720)), nil); err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(original.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err = form.Close(); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/api/assets", &body)
	r.AddCookie(owner.cookie)
	r.Header.Set("Content-Type", form.FormDataContentType())
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != 201 {
		t.Fatal(w.Code, w.Body.String())
	}
	result := parsePageResult[struct{ ID string }](t, w.Body.Bytes())
	key := "image/jpeg" + sessionDigest(original.String())
	var warm []byte
	deadline := time.Now().Add(5 * time.Second)
	for {
		a.thumbnails.mu.Lock()
		queued := len(a.thumbnails.queue)
		warm = a.thumbnails.items[key]
		a.thumbnails.mu.Unlock()
		if queued == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("thumbnail worker did not exit")
		}
		time.Sleep(time.Millisecond)
	}
	if len(warm) == 0 {
		t.Fatal("missing preheated image")
	}
	get := func(c pagesClient) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/api/assets/"+result.ID+"?thumbnail=1", nil)
		r.AddCookie(c.cookie)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
	if got := get(other); got.Code != 404 {
		t.Fatal("cache bypassed authorization")
	}
	f, err := os.Open(assetPath(a.assetDir, sessionDigest(original.String())))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var empty thumbnailCache
	cold := empty.get(t.Context(), f, "cold", "image/jpeg", int64(original.Len()))
	if got := get(owner); got.Code != 200 || !bytes.Equal(cold, warm) || !bytes.Equal(got.Body.Bytes(), cold) {
		t.Fatal("preheating changed thumbnail")
	}
}
