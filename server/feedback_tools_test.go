package server

import (
	"encoding/csv"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestFormOnlyRotation(t *testing.T) {
	_, owner, node, evicted := liveApp(t)
	id := owner.create(t, "只填表单", nil)
	path := "pages/" + id + "/"
	owner.call(t, "PUT", path+"form", M{"fields": []string{"问题"}}, 200)
	owner.call(t, "PUT", path+"share", M{"mode": "form"}, 400)
	owner.call(t, "PUT", path+"share", M{"mode": "read", "formOnly": true}, 400)
	old := shareClient{api: node.api, token: grantLink(t, owner, id, "write")}
	old.call(t, "POST", "share/comments", M{"key": uuid.NewString(), "body": "上一组评论"}, 200)
	join := node.connect(t, old.call(t, "POST", "share/live", nil, 200))
	ticket := parsePageResult[M](t, old.call(t, "POST", "share/live", nil, 200))
	next := parsePageResult[M](t, owner.call(t, "PUT", path+"share", M{"mode": "write", "formOnly": true}, 200))
	if next["mode"] != "form" || next["live"] != false {
		t.Fatal(next)
	}
	select {
	case room := <-evicted:
		if room != join.Room {
			t.Fatal(room)
		}
	default:
		t.Fatal("room not retired")
	}
	ticket["action"] = "join"
	node.call(t, "POST", "live/internal", ticket, 403)
	node.call(t, "POST", "live/internal", join.action("commit", 0, liveDoc("权限变更后编辑")), 403)
	old.call(t, "GET", "share/feedback", nil, 404)
	guest := shareClient{api: node.api, token: next["token"].(string)}
	for _, route := range []string{"share", "share/status"} {
		data := parsePageResult[M](t, guest.call(t, "GET", route, nil, 200))
		if data["mode"] != "form" || data["live"] != false || data["unresolved"] != nil {
			t.Fatal(data)
		}
	}
	questions := parsePageResult[M](t, guest.call(t, "GET", "share/feedback", nil, 200))
	if len(questions) != 2 || questions["fields"] == nil {
		t.Fatal(questions)
	}
	answer := M{"key": uuid.NewString(), "revision": questions["revision"], "answers": []string{"私密答案"}}
	guest.call(t, "POST", "share/responses", answer, 200)
	guest.call(t, "GET", path+"responses", nil, 401)
	guest.call(t, "GET", path+"responses/1/csv", nil, 401)
	guest.cookie = owner.cookie
	guest.call(t, "POST", "share/comments", M{"body": "不允许", "key": uuid.NewString()}, 403)
	guest.call(t, "PUT", "share/content", nil, 403)
	guest.call(t, "POST", "share/live", nil, 403)
	if data := string(guest.call(t, "GET", "share/feedback", nil, 200)); strings.Contains(data, "私密答案") || strings.Contains(data, "上一组评论") {
		t.Fatal(data)
	}
	if data := string(owner.call(t, "GET", path+"responses", nil, 200)); !strings.Contains(data, "私密答案") {
		t.Fatal(data)
	}
	read := shareClient{api: node.api, token: grantLink(t, owner, id, "read")}
	read.call(t, "POST", "share/responses", answer, 403)
	guest.call(t, "POST", "share/responses", answer, 404)
}

func TestCommentBlockAnchor(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "批注", nil)
	path := "pages/" + id
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	block1, block2 := uuid.NewString(), uuid.NewString()
	replace := func(blocks ...string) {
		page := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200))
		var content []M
		for _, block := range blocks {
			content = append(content, M{"type": "paragraph", "attrs": M{"id": block}, "content": []M{{"type": "text", "text": "相同的文字"}}})
		}
		owner.call(t, "PUT", path+"/content", M{"doc": M{"type": "doc", "content": content}, "baseVersion": page.Version, "baseInstanceId": page.InstanceID, "key": uuid.NewString()}, 200)
	}
	replace(block1, block2)
	input := M{"key": uuid.NewString(), "body": "这个段落", "quote": "文字", "blockId": "bad"}
	guest.call(t, "POST", "share/comments", input, 400)
	input["blockId"] = uuid.NewString()
	guest.call(t, "POST", "share/comments", input, 409)
	input["blockId"] = block1
	guest.call(t, "POST", "share/comments", input, 200)
	guest.call(t, "POST", "share/comments", input, 200)
	input["blockId"] = block2
	guest.call(t, "POST", "share/comments", input, 409)
	for _, route := range []string{"share", "share/status"} {
		if data := parsePageResult[M](t, guest.call(t, "GET", route, nil, 200)); data["unresolved"] != float64(1) {
			t.Fatal(data)
		}
	}
	assertAnchor := func(want bool) {
		data := parsePageResult[struct{ Comments []comment }](t, guest.call(t, "GET", "share/feedback", nil, 200))
		if len(data.Comments) != 1 || data.Comments[0].BlockID != block1 || data.Comments[0].Located != want || data.Comments[0].Quote != "文字" {
			t.Fatal(data)
		}
	}
	replace(block2, block1)
	assertAnchor(true)
	replace(block2)
	assertAnchor(false)
	guest.token = grantLink(t, owner, id, "write")
	if data := parsePageResult[M](t, guest.call(t, "GET", "share/status", nil, 200)); data["unresolved"] != nil {
		t.Fatal(data)
	}
	if data := parsePageResult[M](t, owner.call(t, "GET", path+"/share", nil, 200)); data["unresolved"] != float64(1) {
		t.Fatal(data)
	}
}

func TestGroupedResponseCSV(t *testing.T) {
	a := testApp(t)
	owner, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerShares(owner.mux)
	a.registerShares(other.mux)
	id := owner.create(t, "答卷", nil)
	path := "pages/" + id + "/"
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	revision := ""
	setForm := func(fields ...string) {
		owner.call(t, "PUT", path+"form", M{"fields": fields, "revision": revision}, 200)
		revision = parsePageResult[M](t, guest.call(t, "GET", "share/feedback", nil, 200))["revision"].(string)
	}
	submit := func(answers ...string) {
		guest.call(t, "POST", "share/responses", M{"key": uuid.NewString(), "revision": revision, "answers": answers}, 200)
	}
	const multiline = "甲,乙\n\"丙\""
	setForm("=危险题目", "备注")
	for range 30 {
		submit("+1", multiline)
	}
	setForm("备注", "=危险题目")
	submit("下次", "@值")
	data := parsePageResult[struct {
		Groups []responseGroup
		More   bool
	}](t, owner.call(t, "GET", path+"responses", nil, 200))
	if len(data.Groups) != 2 || data.Groups[1].Count != 30 || data.Groups[0].Count != 1 || !data.More {
		t.Fatal(data)
	}
	setForm("=危险题目", "备注")
	submit("-2", "后续答卷")
	csvPath := path + "responses/" + data.Groups[1].Latest + "/csv"
	other.call(t, "GET", csvPath, nil, 404)
	guest.call(t, "GET", csvPath, nil, 401)
	payload := string(owner.call(t, "GET", csvPath, nil, 200))
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(payload, "\ufeff"))).ReadAll()
	if err != nil || len(rows) != 31 || rows[0][1] != "'=危险题目" {
		t.Fatal(err, rows)
	}
	for _, row := range rows[1:] {
		if row[1] != "'+1" || row[2] != multiline {
			t.Fatal(row)
		}
	}
	owner.call(t, "DELETE", "pages/"+id, nil, 200)
	owner.call(t, "GET", csvPath, nil, 404)
}

func TestSpreadsheetText(t *testing.T) {
	for _, cell := range []string{"=1+1", "\t @危险", "-2", "=x,\ny", "\u200b+SUM(B1)", "＝公式"} {
		if spreadsheetText(cell) != "'"+cell {
			t.Fatal(cell)
		}
	}
	if spreadsheetText("a=b") != "a=b" {
		t.Fatal("plain text changed")
	}
}
