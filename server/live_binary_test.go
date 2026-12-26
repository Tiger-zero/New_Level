package server

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
)

func binaryFrame(t *testing.T, metadata M, state []byte) []byte {
	t.Helper()
	body, err := json.Marshal(metadata)
	if err != nil {
		t.Fatal(err)
	}
	frame := binary.BigEndian.AppendUint32(nil, uint32(len(body)))
	return append(append(frame, body...), state...)
}

func plainBody(ids []string, texts ...string) editorNode {
	doc := editorNode{Type: "doc"}
	for i, text := range texts {
		doc.Content = append(doc.Content, editorNode{Type: "paragraph", Attrs: M{"id": ids[i]},
			Content: []editorNode{{Type: "text", Text: text}}})
	}
	return doc
}

func TestLiveBinaryCommitAndCheckpoint(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	ctx := t.Context()
	id := owner.create(t, "增量协作", nil)
	path := "pages/" + id
	guest := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	ticket := parsePageResult[M](t, owner.call(t, "POST", path+"/live", nil, 200))
	ticket["action"] = "join"
	join := node.call(t, "POST", "live/internal", ticket, 200)
	if info := parsePageResult[M](t, join); info["binaryCommit"] != true || info["timing"] != nil {
		t.Fatal("missing binary capability or unexpected diagnostics")
	}
	writer := parsePageResult[liveJoin](t, join)
	writer.Room = ticket["room"].(string)
	reader := node.connect(t, guest.call(t, "POST", "share/live", nil, 200))
	ids := []string{uuid.NewString(), uuid.NewString()}
	full := func(seq int, doc any) M {
		header := writer.action("commit", seq, doc)
		delete(header, "state")
		return header
	}
	patch := func(user liveJoin, seq, index int, text string) M {
		return M{"action": "commit", "room": user.Room, "ticket": user.Permit, "seq": seq,
			"paragraph": M{"index": index, "id": ids[index], "text": text}}
	}
	state := []byte{0, 255, 0, 9}
	send := func(header M, gzipBody, timing bool, status int) M {
		t.Helper()
		frame := binaryFrame(t, header, state)
		if gzipBody {
			var buf bytes.Buffer
			zw := gzip.NewWriter(&buf)
			if _, err := zw.Write(frame); err != nil {
				t.Fatal(err)
			}
			if err := zw.Close(); err != nil {
				t.Fatal(err)
			}
			frame = buf.Bytes()
		}
		req := httptest.NewRequest("POST", "/api/live/internal", bytes.NewReader(frame))
		req.Header.Set("Authorization", "Bearer "+node.token)
		req.Header.Set("Content-Type", liveBinary)
		if gzipBody {
			req.Header.Set("Content-Encoding", "gzip")
		}
		if timing {
			req.Header.Set("X-Thinkflow-Profile", "1")
		}
		w := httptest.NewRecorder()
		node.api.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("got %d want %d: %s", w.Code, status, w.Body)
		}
		result := parsePageResult[M](t, w.Body.Bytes())
		if !timing && result["timing"] != nil {
			t.Fatal("profiling not requested")
		}
		return result
	}
	verify := func(seq int, guest bool, left, right string) {
		t.Helper()
		var current int
		var editedByGuest bool
		var data []byte
		var doc editorNode
		if err := a.db.QueryRow(ctx, `SELECT seq,guest,state,pending FROM live_documents WHERE page_id=$1`, id).Scan(&current, &editedByGuest, &data, &doc); err != nil {
			t.Fatal(err)
		}
		if current != seq || editedByGuest != guest || !bytes.Equal(data, state) || len(doc.Content) != 2 || doc.Content[0].Content[0].Text != left || doc.Content[1].Content[0].Text != right {
			t.Fatal("snapshot or guest flag did not match", current, editedByGuest, data, doc)
		}
		for i, text := range []string{left, right} {
			var indexed string
			if err := a.db.QueryRow(ctx, `SELECT body FROM blocks WHERE page_id=$1 AND id=$2 AND ordinal=$3`, id, ids[i], i+1).Scan(&indexed); err != nil || indexed != text {
				t.Fatal("index disagrees", i, indexed, err)
			}
		}
	}

	if result := send(patch(writer, 0, 0, "无基线"), false, false, 200); result["needDoc"] != true || result["seq"] != nil {
		t.Fatal("cold cache must request full snapshot")
	}
	first := send(full(0, plainBody(ids, "甲", "乙")), true, true, 200)
	if first["seq"] != float64(1) {
		t.Fatal("full write", first)
	}
	timing, ok := first["timing"].(map[string]any)
	if !ok || len(timing) != 8 {
		t.Fatal("unexpected profiling data", first)
	}
	for _, key := range []string{"decode", "queue", "authorize", "validate", "index", "write", "commit", "total"} {
		if value, ok := timing[key].(float64); !ok || value < 0 {
			t.Fatal("invalid timing", key)
		}
	}
	wrong := patch(writer, 1, 0, "错位")
	wrong["paragraph"].(M)["index"] = 1
	if send(wrong, false, false, 200)["needDoc"] != true {
		t.Fatal("accepted mismatched ID")
	}
	send(patch(writer, 0, 1, "过期"), false, false, 409)
	send(patch(reader, 1, 0, "空\x00字符"), false, false, 400)
	verify(1, false, "甲", "乙")

	previous := a.live.previousIndex(writer.Room, 1)
	state[2]++
	if result := send(patch(reader, 1, 1, "乙🌱"), false, false, 200); result["seq"] != float64(2) {
		t.Fatal(result)
	}
	state[2]++
	if result := send(patch(writer, 2, 0, "甲<>&"), true, false, 200); result["seq"] != float64(3) {
		t.Fatal(result)
	}
	if previous == nil || previous.blocks[1].Body != "乙" {
		t.Fatal("modified an immutable snapshot")
	}
	verify(3, true, "甲<>&", "乙🌱")

	node.call(t, "POST", "live/internal", writer.action("checkpoint", 3, nil), 200)
	state[2]++
	if result := send(patch(writer, 3, 1, "新乙"), false, false, 200); result["seq"] != float64(4) {
		t.Fatal(result)
	}
	verify(4, false, "甲<>&", "新乙")
	var archived string
	if err := a.db.QueryRow(ctx, `SELECT doc#>>'{content,1,content,0,text}' FROM page_versions WHERE page_id=$1 AND version=2`, id).Scan(&archived); err != nil || archived != "乙🌱" {
		t.Fatal("changed history", archived, err)
	}

	// A rich owner snapshot cannot qualify for any following guest patch.
	rich := plainBody(ids, "甲<>&", "新乙")
	rich.Content[0].Attrs["private"] = "保留"
	unsafe := full(4, rich)
	unsafe["ticket"] = reader.Permit
	send(unsafe, false, false, 400)
	verify(4, false, "甲<>&", "新乙")
	send(full(4, rich), false, false, 200)
	if send(patch(reader, 5, 1, "拒绝增量"), false, false, 200)["needDoc"] != true {
		t.Fatal("rich snapshot reused")
	}
	verify(5, false, "甲<>&", "新乙")
	grantLink(t, owner, id, "read")
	send(patch(reader, 5, 0, "已撤销"), false, false, 403)
}

func TestLiveBinaryFrameValidation(t *testing.T) {
	valid := M{"ticket": "permit", "room": "r", "action": "commit", "seq": 1, "doc": liveDoc("正文")}
	encode := func(m M) []byte { return binaryFrame(t, m, []byte{42}) }
	read := func(frame []byte) error {
		req := httptest.NewRequest("POST", "/", bytes.NewReader(frame))
		req.Header.Set("Content-Type", liveBinary)
		var b liveRequest
		return b.read(req)
	}
	if err := read(encode(valid)); err != nil {
		t.Fatal(err)
	}
	for i, frame := range [][]byte{
		nil, {0, 0, 0}, {0, 0, 0, 4, '{'}, {0, 0, 0, 1, 0xff, 1}, {255, 255, 255, 255},
		binaryFrame(t, valid, nil), encode(M{"action": "join", "seq": 0, "doc": liveDoc("正文")}),
		encode(M{"action": "commit", "seq": 0}), encode(M{"action": "commit", "seq": 0, "state": "AQID", "doc": liveDoc("正文")}),
		encode(M{"action": "commit", "seq": 0, "paragraph": M{"text": "正文", "id": uuid.NewString()}}),
		encode(M{"action": "commit", "seq": 0, "paragraph": M{"index": -1, "text": "正文", "id": uuid.NewString()}}),
		encode(M{"action": "commit", "seq": 0, "paragraph": M{"index": 0, "text": "正文", "id": uuid.NewString(), "attrs": M{"href": "invalid"}}}),
		encode(M{"action": "commit", "seq": 0, "doc": liveDoc("正文"), "paragraph": M{"index": 0, "text": "正文", "id": uuid.NewString()}}),
	} {
		if err := read(frame); err == nil {
			t.Fatalf("accepted invalid frame %d", i)
		}
	}
}

func TestLiveParagraphBounds(t *testing.T) {
	id := uuid.NewString()
	prior := &roomIndex{plainSize: maxCachedDoc, blocks: []indexedBlock{{ID: id, Type: "paragraph", Body: "a"}}}
	index := 0
	b := liveRequest{paragraph: &liveParagraph{Index: &index, ID: id, Text: "xx"}}
	if b.applyParagraph(prior) {
		t.Fatal("exceeded bounded cache")
	}
	b.paragraph.Text = "b"
	if !b.applyParagraph(prior) {
		t.Fatal("did not accept exact boundary")
	}
}

// Two deliveries can race on the same cached snapshot. Exactly one may
// advance the sequence, and its text, Yjs state and index must stay paired.
func TestLiveBinaryConcurrentParagraphs(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	id := owner.create(t, "并发编辑", nil)
	grantLink(t, owner, id, "write")
	editor := node.connect(t, owner.call(t, "POST", "pages/"+id+"/live", nil, 200))
	block := uuid.NewString()
	// Seed through the legacy transport, then switch to binary commit.
	node.call(t, "POST", "live/internal", editor.action("commit", 0, plainBody([]string{block}, "原文")), 200)
	start := make(chan struct{})
	type result struct {
		status int
		text   string
	}
	done := make(chan result, 2)
	for _, text := range []string{"甲", "乙"} {
		frame := binaryFrame(t, M{
			"action": "commit", "room": editor.Room, "ticket": editor.Permit, "seq": 1,
			"paragraph": M{"index": 0, "id": block, "text": text},
		}, []byte(text))
		go func() {
			req := httptest.NewRequest("POST", "/api/live/internal", bytes.NewReader(frame))
			req.Header.Set("Content-Type", liveBinary)
			req.Header.Set("Authorization", "Bearer "+node.token)
			w := httptest.NewRecorder()
			<-start
			node.api.ServeHTTP(w, req)
			done <- result{w.Code, text}
		}()
	}
	close(start)
	winner, other := <-done, <-done
	if other.status == 200 {
		winner, other = other, winner
	}
	if winner.status != 200 || other.status != 409 {
		t.Fatal("expected one acceptance, one stale sequence", winner, other)
	}
	var seq int
	var state []byte
	var pending, indexed string
	err := a.db.QueryRow(t.Context(), `SELECT d.seq,d.state,d.pending#>>'{content,0,content,0,text}',b.body
        FROM live_documents d JOIN blocks b ON b.page_id=d.page_id WHERE d.page_id=$1 AND b.id=$2`, id, block).
		Scan(&seq, &state, &pending, &indexed)
	current := a.live.previousIndex(editor.Room, 2)
	if err != nil || seq != 2 || string(state) != winner.text || pending != winner.text || indexed != winner.text ||
		current == nil || len(current.blocks) != 1 || current.blocks[0].Body != winner.text {
		t.Fatal("committed snapshot and cache disagree", seq, pending, indexed, err)
	}
}
