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
	"runtime"
	"sync"

	"golang.org/x/image/draw"
	"golang.org/x/sync/semaphore"
)

// Only the recent-images gallery requests this size. Keep a bounded set
// of derived bytes in memory, never in the backup/restore asset directory.
const thumbnailEdge = 320

type thumbnailCache struct {
	mu       sync.Mutex
	items    map[string][]byte
	order    []string
	pending  map[string]chan struct{}
	slots    *semaphore.Weighted
	capacity int64
	queue    []thumbnailJob
}

type thumbnailJob struct {
	path, sha, kind string
	size            int64
}

// One short-lived worker per app. Only queue paths, never open files, original
// bytes or request contexts. Busy galleries take priority over speculative work.
func (c *thumbnailCache) preheat(path, sha, kind string, size int64) {
	if size > 4<<20 || (kind != "image/jpeg" && kind != "image/png") {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	key := kind + sha
	if _, ok := c.items[key]; ok || len(c.queue) >= 4 || c.pending[key] != nil {
		return
	}
	for _, job := range c.queue {
		if job.sha == sha && job.kind == kind {
			return
		}
	}
	c.queue = append(c.queue, thumbnailJob{path, sha, kind, size})
	if len(c.queue) == 1 {
		go c.drain()
	}
}

func (c *thumbnailCache) drain() {
	c.mu.Lock()
	for len(c.queue) > 0 {
		job := c.queue[0]
		c.mu.Unlock()
		if f, err := os.Open(job.path); err == nil {
			if stat, err := f.Stat(); err == nil && stat.Mode().IsRegular() && stat.Size() == job.size {
				c.load(context.Background(), f, job.sha, job.kind, job.size, true)
			}
			f.Close()
		}
		c.mu.Lock()
		c.queue = c.queue[1:]
	}
	c.queue = nil
	c.mu.Unlock()
}

// Small images share up to four CPU slots. The weights ensure active images
// total at most 16 MP, including on a NAS with one, two or three CPUs.
func thumbnailWeight(pixels int, capacity int64) int64 {
	if pixels > 8_000_000 {
		return capacity
	}
	if pixels > 4_000_000 {
		return (capacity + 1) / 2
	}
	return 1
}

// Authorization and opening the original happen before this, even for hits.
// Same-image requests share one conversion; other hits never wait on a decoder.
func (c *thumbnailCache) get(ctx context.Context, f *os.File, sha, kind string, size int64) []byte {
	return c.load(ctx, f, sha, kind, size, false)
}
func (c *thumbnailCache) load(ctx context.Context, f *os.File, sha, kind string, size int64, background bool) []byte {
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
		if background && len(c.pending) != 0 {
			c.mu.Unlock()
			return nil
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
			c.capacity = int64(min(4, runtime.GOMAXPROCS(0)))
			c.slots = semaphore.NewWeighted(c.capacity)
		}
		c.pending[key] = make(chan struct{})
		c.mu.Unlock()
		break
	}
	data := c.makeThumbnail(ctx, f, kind, size, background)
	c.mu.Lock()
	defer c.mu.Unlock()
	close(c.pending[key])
	delete(c.pending, key)
	// A cancelled owner must not poison the cache: a waiting request retries
	// using its own open file and context.
	if ctx.Err() != nil || (background && data == nil) {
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

func (c *thumbnailCache) makeThumbnail(ctx context.Context, f *os.File, kind string, size int64, background bool) []byte {
	// Use independent section readers so all fallback paths preserve the
	// full file, its cursor and range handling.
	reader := func() io.Reader { return io.NewSectionReader(f, 0, size) }
	cfg, format, err := image.DecodeConfig(reader())
	if err != nil || "image/"+format != kind || cfg.Width < 1 || cfg.Height < 1 ||
		cfg.Width > 16_000_000/cfg.Height || max(cfg.Width, cfg.Height) <= thumbnailEdge {
		return nil
	}
	pixels := cfg.Width * cfg.Height
	// Leave large originals to an explicit request. Do not cache this skip.
	if background && pixels > 4_000_000 {
		return nil
	}
	weight := thumbnailWeight(pixels, c.capacity)
	if c.slots.Acquire(ctx, weight) != nil {
		return nil
	}
	defer c.slots.Release(weight)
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
