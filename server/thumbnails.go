package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"sync"

	"golang.org/x/image/draw"
)

// Only the recent-images gallery requests this size. Keep a bounded set
// of derived bytes in memory, never in the backup/restore asset directory.
const thumbnailEdge = 320

type thumbnailCache struct {
	mu    sync.Mutex
	items map[string][]byte
	order []string
}

// Serialize decodes on small NAS hosts. The caller has already authorized
// the current request and opened the original, even on cache hits.
func (c *thumbnailCache) get(ctx context.Context, f *os.File, sha, kind string, size int64) []byte {
	if (kind != "image/jpeg" && kind != "image/png") || size > 16<<20 {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() != nil {
		return nil
	}
	key := kind + sha
	if data, ok := c.items[key]; ok {
		return data
	}
	data := makeThumbnail(f, kind, size)
	if c.items == nil {
		c.items = make(map[string][]byte)
	}
	// Cache decisions to keep originals, too (small images, unsupported
	// encodings and oversized dimensions). At most 48 x 192 KiB of payload.
	if len(c.order) == 48 {
		delete(c.items, c.order[0])
		c.order = c.order[1:]
	}
	c.order = append(c.order, key)
	c.items[key] = data
	return data
}

func makeThumbnail(f *os.File, kind string, size int64) []byte {
	// Use independent section readers so all fallback paths preserve the
	// full file, its cursor and range handling.
	reader := func() io.Reader { return io.NewSectionReader(f, 0, size) }
	cfg, format, err := image.DecodeConfig(reader())
	if err != nil || "image/"+format != kind || cfg.Width < 1 || cfg.Height < 1 ||
		cfg.Width > 16_000_000/cfg.Height || max(cfg.Width, cfg.Height) <= thumbnailEdge {
		return nil
	}
	// Browsers honor EXIF orientation and APNG animation. Never flatten those
	// into an incorrectly oriented or static thumbnail.
	if !staticImage(f, format) {
		return nil
	}
	src, _, err := image.Decode(reader())
	if err != nil {
		return nil
	}
	scale := max(cfg.Width, cfg.Height)
	width := max(1, (cfg.Width*thumbnailEdge+scale/2)/scale)
	height := max(1, (cfg.Height*thumbnailEdge+scale/2)/scale)
	dst := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, src.Bounds(), draw.Src, nil)
	var output bytes.Buffer
	if format == "jpeg" {
		err = jpeg.Encode(&output, dst, &jpeg.Options{Quality: 82})
	} else {
		encoder := png.Encoder{CompressionLevel: png.BestSpeed}
		err = encoder.Encode(&output, dst)
	}
	if err != nil || int64(output.Len()) >= size || output.Len() > 192<<10 {
		return nil
	}
	return bytes.Clone(output.Bytes())
}

// Follow container boundaries rather than looking for strings inside pixel
// data. Metadata may extend far beyond the first 64 KiB. Fail closed on an
// unfamiliar header, truncation or too many segments.
func staticImage(f io.ReaderAt, format string) bool {
	var header [8]byte
	pos := int64(2) // JPEG SOI
	if format == "png" {
		pos = 8
	}
	for range 256 {
		if _, err := f.ReadAt(header[:], pos); err != nil {
			return false
		}
		if format == "png" {
			switch string(header[4:]) {
			case "acTL", "eXIf":
				return false
			case "IEND":
				return true
			}
			pos += 12 + int64(binary.BigEndian.Uint32(header[:]))
			continue
		}
		if header[0] != 0xff || header[1] == 0xe1 {
			return false
		} // APP1 can carry EXIF/XMP
		if header[1] == 0xda {
			return true
		} // start of scan
		length := binary.BigEndian.Uint16(header[2:])
		if length < 2 {
			return false
		}
		pos += int64(length) + 2
	}
	return false
}
