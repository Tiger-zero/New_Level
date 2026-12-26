package server

import (
	"slices"
	"testing"

	"github.com/google/uuid"
)

func TestIndexChanges(t *testing.T) {
	a := []indexedBlock{{ID: "one", Type: "paragraph"}, {ID: "two", Type: "paragraph"}}
	if indexChanges(a, a) == nil || indexChanges(nil, a) != nil || indexChanges(a, a[1:]) != nil ||
		indexChanges(a, []indexedBlock{a[1], a[0]}) != nil {
		t.Fatal("unsafe or missing structural fallback")
	}
	for _, change := range []func(*indexedBlock){
		func(b *indexedBlock) { b.Body = "abc" }, func(b *indexedBlock) { b.TaskState = "doing" },
		func(b *indexedBlock) { b.Image = "asset" }, func(b *indexedBlock) { b.Checked = true },
		func(b *indexedBlock) { b.LinkedPages = []string{"link"} }, func(b *indexedBlock) { b.TaskDate = "2027-01-01" },
	} {
		b := slices.Clone(a)
		change(&b[1])
		if delta := indexChanges(a, b); len(delta) != 1 || delta[0].Ordinal != 2 || delta[0].ID != "two" {
			t.Fatal("missed field change", delta)
		}
	}
	c := &collaboration{}
	c.rememberIndex(roomIndex{room: "r", seq: 3, blocks: a})
	c.rememberIndex(roomIndex{room: "r", seq: 2, blocks: a})
	if c.previousIndex("r", 3) == nil || c.previousIndex("r", 2) != nil || c.previousIndex("s", 3) != nil {
		t.Fatal("reused stale snapshot")
	}
	for _, key := range []string{"a", "b", "c", "d"} {
		c.rememberIndex(roomIndex{room: key, seq: 1, blocks: a})
	}
	if c.previousIndex("r", 3) != nil || len(c.indexes) != 4 {
		t.Fatal("index cache was not bounded")
	}
}

func TestSparsePatchAndLiveIndex(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	ctx := t.Context()
	paragraph := func(id, body string) M {
		return M{"type": "paragraph", "attrs": M{"id": id}, "content": []M{{"type": "text", "text": body}}}
	}
	id := uuid.NewString()
	nested := M{"type": "blockquote", "attrs": M{"id": uuid.NewString()}, "content": []M{paragraph(uuid.NewString(), "保留")}}
	items := []M{nested, paragraph(id, "原文")}
	doc := M{"type": "doc", "content": items}
	p := parsePageResult[pageSnapshot](t, owner.call(t, "POST", "pages", M{"title": "索引", "doc": doc}, 201))
	foreign := owner.create(t, "其他页面", nil)
	var foreignID string
	if err := a.db.QueryRow(ctx, "SELECT id FROM blocks WHERE page_id=$1 LIMIT 1", foreign).Scan(&foreignID); err != nil {
		t.Fatal(err)
	}
	check := func(body string, position, count int) {
		t.Helper()
		var text string
		var ordinal, n int
		if err := a.db.QueryRow(ctx, `SELECT body,ordinal,(SELECT count(*) FROM blocks WHERE page_id=$1)
     FROM blocks WHERE page_id=$1 AND id=$2`, p.ID, id).Scan(&text, &ordinal, &n); err != nil || text != body || ordinal != position || n != count {
			t.Fatal(text, ordinal, n, err)
		}
	}
	// Count even zero-row DELETE statements in this isolated test database.
	if _, err := a.db.Exec(ctx, `CREATE TABLE index_scans (n int);
 CREATE FUNCTION count_scans() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO index_scans VALUES (1); RETURN NULL; END $$;
 CREATE TRIGGER scans BEFORE DELETE ON blocks FOR EACH STATEMENT EXECUTE FUNCTION count_scans()`); err != nil {
		t.Fatal(err)
	}
	items[1] = paragraph(id, "修改")
	path := "pages/" + p.ID
	owner.call(t, "PUT", path+"/content", M{"baseVersion": 1, "baseInstanceId": p.InstanceID, "key": "patch", "patch": M{"paragraphs": []M{{"index": 1, "block": items[1]}}}}, 200)
	check("修改", 3, 3)
	grantLink(t, owner, p.ID, "write")
	editor := node.connect(t, owner.call(t, "POST", path+"/live", nil, 200))
	commit := func(seq int, body M, code int) {
		t.Helper()
		node.call(t, "POST", "live/internal", editor.action("commit", seq, body), code)
	}
	commit(0, doc, 200)
	commit(1, M{"type": "doc", "content": []M{paragraph(foreignID, "冲突")}}, 400)
	if a.live.previousIndex(editor.Room, 2) != nil {
		t.Fatal("cached a rejected write")
	}
	items[1] = paragraph(id, "协作")
	commit(1, doc, 200)
	commit(2, doc, 200)
	check("协作", 3, 3)
	var scans int
	if err := a.db.QueryRow(ctx, "SELECT count(*) FROM index_scans").Scan(&scans); err != nil || scans != 1 {
		t.Fatal("unexpected full scan count", scans, err)
	}
	items[0], items[1] = items[1], items[0]
	commit(3, doc, 200)
	check("协作", 1, 3)
	commit(4, M{"type": "doc", "content": items[:1]}, 200)
	check("协作", 1, 1)
	commit(5, liveDoc("替换"), 200)
	var ok bool
	if err := a.db.QueryRow(ctx, `SELECT NOT EXISTS(SELECT FROM blocks WHERE id=$1) AND EXISTS(SELECT FROM blocks WHERE page_id=$2 AND id=$3)`, id, foreign, foreignID).Scan(&ok); err != nil || !ok {
		t.Fatal("wrong delete scope", err)
	}
}
