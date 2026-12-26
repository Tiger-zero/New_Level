package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strings"
	"unicode/utf8"
)

const (
	liveBinary = "application/vnd.thinkflow.commit"
	liveLimit  = 16 << 20
)

type liveParagraph struct {
	Index    *int
	ID, Text string
}

// A negotiated commit is a uint32 BE JSON length, the JSON metadata and
// the raw Yjs state to EOF. Legacy JSON, including gzip, is still accepted.
// Only this strict decoder can populate the private paragraph field.
func (b *liveRequest) read(r *http.Request) error {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != liveBinary {
		return decode(r, b)
	}
	invalid := fail(400, "协作提交帧无效")
	var size [4]byte
	if _, err := io.ReadFull(r.Body, size[:]); err != nil {
		return invalid
	}
	n := binary.BigEndian.Uint32(size[:])
	if n > liveLimit+4096 {
		return fail(413, "协作文档过大")
	}
	meta := make([]byte, n)
	if _, err := io.ReadFull(r.Body, meta); err != nil || !utf8.Valid(meta) {
		return invalid
	}
	var header struct {
		Action, Ticket, Room string
		Seq                  *int64
		Doc                  json.RawMessage
		Paragraph            *liveParagraph
	}
	dec := json.NewDecoder(bytes.NewReader(meta))
	dec.DisallowUnknownFields()
	if dec.Decode(&header) != nil || len(bytes.TrimSpace(meta[dec.InputOffset():])) != 0 ||
		header.Action != "commit" || header.Seq == nil || *header.Seq < 0 ||
		(header.Paragraph == nil) == (header.Doc == nil) {
		return invalid
	}
	if p := header.Paragraph; p != nil && (p.Index == nil || *p.Index < 0 ||
		!validUUID(p.ID) || p.Text == "" || strings.ContainsRune(p.Text, 0)) {
		return invalid
	}

	// Reject truncated gzip streams as well as missing or over-limit states.
	var state bytes.Buffer
	if cap := r.ContentLength - int64(n) - 4; cap > 0 && cap <= liveLimit {
		state.Grow(int(cap) + bytes.MinRead)
	}
	if _, err := state.ReadFrom(io.LimitReader(r.Body, liveLimit+1)); err != nil || state.Len() == 0 {
		return invalid
	}
	if state.Len() > liveLimit || len(header.Doc) > liveLimit {
		return fail(413, "协作文档过大")
	}
	b.Action, b.Room, b.Ticket, b.Seq = header.Action, header.Room, header.Ticket, header.Seq
	b.Doc, b.State, b.paragraph = header.Doc, state.Bytes(), header.Paragraph
	return nil
}
