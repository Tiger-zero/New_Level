package server

import (
	"bytes"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"testing"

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
