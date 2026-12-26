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
	"golang.org/x/sync/semaphore"
)

// Only the recent-images gallery requests this size. Keep a bounded set
// of derived bytes in memory, never in the backup/restore asset directory.
const thumbnailEdge = 320

type thumbnailCache struct {
	mu      sync.Mutex
	items   map[string][]byte
	order   []string
	pending map[string]chan struct{}
	slots   *semaphore.Weighted
}

// Authorization and opening the original happen before this, even for hits.
// Same-image requests share one conversion; other hits never wait on a decoder.
func (c *thumbnailCache) get(ctx context.Context, f *os.File, sha, kind string, size int64) []byte {
	if (kind != "image/jpeg" && kind != "image/png") || size > 16<<20 {
		return nil
	}
	key := kind + sha
	for {
		if ctx.Err() != nil {
			return nil
		}
		c.mu.Lock()
		if data, ok := c.items[key]; ok {
			c.mu.Unlock()
			return data
		}
		if done := c.pending[key]; done != nil {
			c.mu.Unlock()
			select {
			case <-ctx.Done():
				return nil
			case <-done:
				continue
			}
		}
		if c.pending == nil {
			c.pending = make(map[string]chan struct{})
			c.items = make(map[string][]byte)
			c.slots = semaphore.NewWeighted(2)
		}
		c.pending[key] = make(chan struct{})
		c.mu.Unlock()
		break
	}
	data := makeThumbnail(ctx, c.slots, f, kind, size)
	c.mu.Lock()
	defer c.mu.Unlock()
	close(c.pending[key])
	delete(c.pending, key)
	// A cancelled owner must not poison the cache: a waiting request retries
	// using its own open file and context.
	if ctx.Err() != nil {
		return nil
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

func makeThumbnail(ctx context.Context, slots *semaphore.Weighted, f *os.File, kind string, size int64) []byte {
	// Use independent section readers so all fallback paths preserve the
	// full file, its cursor and range handling.
	reader := func() io.Reader { return io.NewSectionReader(f, 0, size) }
	cfg, format, err := image.DecodeConfig(reader())
	if err != nil || "image/"+format != kind || cfg.Width < 1 || cfg.Height < 1 ||
		cfg.Width > 16_000_000/cfg.Height || max(cfg.Width, cfg.Height) <= thumbnailEdge {
		return nil
	}
	// Limit the combined pixel budget to that of one 16 MP decode on a NAS.
	weight := int64(1)
	if cfg.Width*cfg.Height > 8_000_000 {
		weight = 2
	}
	if slots.Acquire(ctx, weight) != nil {
		return nil
	}
	defer slots.Release(weight)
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
