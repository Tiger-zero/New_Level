package server

import (
	"encoding/csv"
	"math/big"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestCSVUsesSubmittedNumberType(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "收支明细", nil)
	path := "pages/" + id + "/"
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	fields := []string{"备注", "-调整金额"}
	revision := ""
	configure := func(questions []question) {
		owner.call(t, "PUT", path+"form", M{"fields": fields, "questions": questions, "revision": revision}, 200)
		revision = parsePageResult[M](t, guest.call(t, "GET", "share/feedback", nil, 200))["revision"].(string)
	}
	submit := func(value string) {
		guest.call(t, "POST", "share/responses", M{
			"key": uuid.NewString(), "revision": revision, "answers": []string{value, value},
		}, 200)
	}
	configure([]question{{Type: "text", Optional: true}, {Type: "number", Optional: true}})
	submit("10.00")
	submit("-2.50")
	submit("0")
	submit("")
	// Same labels, new all-text form. Neither group can inherit the other's types.
	configure(nil)
	submit("-2.50")
	groups := parsePageResult[struct{ Groups []responseGroup }](t, owner.call(t, "GET", path+"responses", nil, 200)).Groups
	if len(groups) != 2 || groups[1].Stats[1].Total != "7.50" {
		t.Fatal(groups)
	}
	export := func(group responseGroup) [][]string {
		raw := owner.call(t, "GET", path+"responses/"+group.Latest+"/csv", nil, 200)
		rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(string(raw), "\ufeff"))).ReadAll()
		if err != nil || len(rows) != group.Count+1 || rows[0][2] != "'-调整金额" {
			t.Fatal(rows, err)
		}
		return rows
	}
	rows := export(groups[1])
	if rows[2][1] != "'-2.50" || rows[2][2] != "-2.50" || rows[3][2] != "0" || rows[4][2] != "" || export(groups[0])[1][2] != "'-2.50" {
		t.Fatal(rows)
	}
	var total big.Rat
	for _, row := range rows[1:] {
		if row[2] == "" {
			continue
		}
		number, ok := new(big.Rat).SetString(row[2])
		if !ok {
			t.Fatal(row)
		}
		total.Add(&total, number)
	}
	if total.FloatString(2) != groups[1].Stats[1].Total {
		t.Fatal(total.String())
	}
}

func TestTypedResponses(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "活动报名", nil)
	path := "pages/" + id + "/"
	grant := parsePageResult[M](t, owner.call(t, "PUT", path+"share", M{"mode": "write", "formOnly": true}, 200))
	guest := shareClient{api: a.routes(nil), token: grant["token"].(string)}
	fields := []string{"场次", "人数", "日期", "备注"}
	questions := []question{{Type: "single", Options: []string{"A", "B"}}, {Type: "number"}, {Type: "date"}, {Type: "text", Optional: true}}
	revision := ""
	configure := func() {
		owner.call(t, "PUT", path+"form", M{"fields": fields, "questions": questions, "revision": revision}, 200)
		f := parsePageResult[M](t, guest.call(t, "GET", "share/feedback", nil, 200))
		if f["questions"] == nil || len(f) != 3 {
			t.Fatal(f)
		}
		revision = f["revision"].(string)
	}
	configure()
	submit := func(answers []string, code int) M {
		body := M{"revision": revision, "answers": answers, "key": uuid.NewString()}
		guest.call(t, "POST", "share/responses", body, code)
		return body
	}
	for i, value := range []string{"C", "2e8", "2025-02-29"} {
		answers := []string{"A", "1", "2028-02-29", ""}
		answers[i] = value
		submit(answers, 400)
		answers[i] = ""
		submit(answers, 400)
	}
	valid := submit([]string{" A ", "0.1", "2028-02-29", ""}, 200)
	submit([]string{"B", "0.2", "2028-02-29", "仅作者可读"}, 200)
	questions[0].Options = []string{"A", "C"}
	configure()
	guest.call(t, "POST", "share/responses", valid, 200)
	submit([]string{"C", "5", "2028-03-01", ""}, 200)
	data := parsePageResult[struct{ Groups []responseGroup }](t, owner.call(t, "GET", path+"responses", nil, 200))
	if len(data.Groups) != 2 || data.Groups[1].Count != 2 || data.Groups[0].Count != 1 {
		t.Fatal(data)
	}
	stats := data.Groups[1].Stats
	if len(stats) != 4 || stats[0].Counts["A"] != 1 || stats[0].Counts["B"] != 1 || stats[1].Total != "0.3" || stats[3].Answered != 1 {
		t.Fatal(stats)
	}
	csv := string(owner.call(t, "GET", path+"responses/"+data.Groups[1].Latest+"/csv", nil, 200))
	if !strings.Contains(csv, "仅作者可读") || strings.Contains(csv, "2028-03-01") {
		t.Fatal(csv)
	}
	latest := guest.call(t, "GET", "share/feedback?blocks=1", nil, 200)
	if strings.Contains(string(latest), "仅作者可读") || strings.Contains(string(latest), "blocks") {
		t.Fatal("form link leaked metadata")
	}
}

func TestBadQuestions(t *testing.T) {
	for _, q := range []question{
		{Type: "single", Options: []string{"重复", " 重复 "}},
		{Type: "single", Options: []string{"a", ""}},
		{Type: "single", Options: []string{"a"}},
		{Type: "url"},
		{Type: "date", Options: []string{"无关字段"}},
	} {
		if _, err := normalizeQuestions([]question{q}, []string{"题目"}); err == nil {
			t.Fatalf("accepted %+v", q)
		}
	}
}

func TestBlockDiscussionScope(t *testing.T) {
	a := testApp(t)
	owner := newPagesClient(t, a)
	a.registerShares(owner.mux)
	id := owner.create(t, "段落讨论", nil)
	path := "pages/" + id
	page := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path, nil, 200))
	block := uuid.NewString()
	paragraph := M{"type": "paragraph", "attrs": M{"id": block}, "content": []M{{"type": "text", "text": "目标段落"}}}
	owner.call(t, "PUT", path+"/content", M{"doc": M{"type": "doc", "content": []M{paragraph}}, "baseVersion": page.Version, "baseInstanceId": page.InstanceID, "key": uuid.NewString()}, 200)
	guest := shareClient{api: a.routes(nil), token: grantLink(t, owner, id, "write")}
	post := func() {
		guest.call(t, "POST", "share/comments", M{"key": uuid.NewString(), "blockId": block, "quote": "目标", "body": "问题"}, 200)
	}
	post()
	guest.token = grantLink(t, owner, id, "write")
	post()
	data := parsePageResult[struct{ Blocks map[string]int }](t, guest.call(t, "GET", "share/feedback?blocks=1", nil, 200))
	if data.Blocks[block] != 1 {
		t.Fatal(data)
	}
	for range 51 {
		post()
	}
	group := parsePageResult[struct{ Blocks map[string]int }](t, owner.call(t, "GET", path+"/feedback?blocks=1", nil, 200))
	if group.Blocks[block] != 53 {
		t.Fatal(group)
	}
	guest.call(t, "GET", "share/feedback?block=oops", nil, 400)
	guest.call(t, "POST", "share/comments", M{"key": uuid.NewString(), "body": "整页问题"}, 200)
	segment := parsePageResult[struct {
		Comments []comment
		More     bool
	}](t, guest.call(t, "GET", "share/feedback?block="+block, nil, 200))
	if len(segment.Comments) != 50 || !segment.More || segment.Comments[0].BlockID != block {
		t.Fatal("missing paragraph filter")
	}
	owner.call(t, "PATCH", path+"/comments/"+segment.Comments[0].ID, M{"resolved": true}, 200)
	latest := parsePageResult[struct{ Blocks map[string]int }](t, guest.call(t, "GET", "share/feedback?blocks=1", nil, 200))
	if latest.Blocks[block] != 51 {
		t.Fatal(latest)
	}
}
