package server

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
)

func TestPatchSizeAccountsForHTMLEscaping(t *testing.T) {
	const compact = `{"type":"text","text":"<中文>&"}`
	root := parsePageResult[editorNode](t, []byte(compact))
	raw, err := json.Marshal(root)
	if err != nil || len(raw) <= len(compact) {
		t.Fatal("expected HTML escaping")
	}
	if got, err := checkPatchSize(root, raw, len(compact)); err != nil || string(got) != compact {
		t.Fatalf("compact text at limit rejected: %s %v", got, err)
	}
	if _, err := checkPatchSize(root, raw, len(compact)-1); err == nil {
		t.Fatal("accepted oversized document")
	}
}

func TestParagraphPatch(t *testing.T) {
	a, owner, node, _ := liveApp(t)
	blockID := uuid.NewString()
	p := func(id, text string) M {
		return M{"type": "paragraph", "attrs": M{"id": id}, "content": []M{{"type": "text", "text": text}}}
	}
	doc := M{"type": "doc", "content": []M{p(blockID, "原文"), p(uuid.NewString(), "保留")}}
	page := parsePageResult[pageSnapshot](t, owner.call(t, "POST", "pages", M{"title": "段落", "doc": doc}, 201))
	path := "pages/" + page.ID
	save := func(edits ...M) M {
		return M{"baseVersion": 1, "baseInstanceId": page.InstanceID, "key": "edit", "patch": M{"paragraphs": edits}}
	}
	edit := M{"index": 0, "block": p(blockID, "修改后")}
	request := save(edit)
	for _, bad := range []M{
		save(), save(edit, edit),
		save(M{"index": 1, "block": edit["block"]}),
		save(M{"index": -1, "block": edit["block"]}),
		save(M{"index": 0, "block": p(uuid.NewString(), "错误编号")}),
		save(M{"index": 0, "block": M{"type": "paragraph", "attrs": M{"id": blockID}, "content": []M{{"type": "table"}}}}),
	} {
		owner.call(t, "PUT", path+"/content", bad, 400)
	}
	both := save(edit)
	both["doc"] = doc
	owner.call(t, "PUT", path+"/content", both, 400)
	owner.call(t, "POST", path+"/history/1/restore", request, 400)
	newPagesClient(t, a).call(t, "PUT", path+"/content", request, 404)
	wrongInstance := save(edit)
	wrongInstance["baseInstanceId"] = uuid.NewString()
	owner.call(t, "PUT", path+"/content", wrongInstance, 409)
	for range 2 {
		if got := parsePageResult[pageSnapshot](t, owner.call(t, "PUT", path+"/content", request, 200)); got.Version != 2 {
			t.Fatal("retry created another version", got.Version)
		}
	}
	owner.call(t, "PUT", path+"/content", save(M{"index": 0, "block": p(blockID, "不同请求")}), 400)
	request["key"] = "stale"
	owner.call(t, "PUT", path+"/content", request, 409)
	for suffix, text := range map[string]string{"/history/1": "原文", "": "修改后"} {
		snapshot := parsePageResult[pageSnapshot](t, owner.call(t, "GET", path+suffix, nil, 200))
		root := parsePageResult[editorNode](t, snapshot.Doc)
		if root.Content[0].Attrs["id"] != blockID || root.Content[0].Content[0].Text != text || root.Content[1].Content[0].Text != "保留" {
			t.Fatal("unexpected history", string(snapshot.Doc))
		}
	}
	guest := shareClient{api: node.api, token: grantLink(t, owner, page.ID, "write")}
	request["baseVersion"] = 2
	guest.call(t, "PUT", "share/content", request, 400)
	owner.call(t, "PUT", path+"/content", request, 409)
}

func TestTaskPatch(t *testing.T) {
	c := newPagesClient(t, testApp(t))
	item := M{"type": "taskItem", "attrs": M{"taskState": "doing", "taskDate": "2028-02-29"}, "content": []M{
		{"type": "paragraph", "content": []M{{"type": "text", "text": "原有文字"}}},
	}}
	doc := M{"type": "doc", "content": []M{{"type": "taskList", "content": []M{item}}}}
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "清单", "doc": doc}, 201))
	list := func() taskResult {
		return parsePageResult[[]taskResult](t, c.call(t, "GET", "tasks", nil, 200))[0]
	}
	task := list()
	if task.Version != 1 || task.InstanceID != page.InstanceID || task.PageID != page.ID {
		t.Fatal("missing task baseline", task)
	}
	save := func(key, id string, set M, status int) {
		t.Helper()
		c.call(t, "PUT", "pages/"+task.PageID+"/content", M{
			"key": key, "baseVersion": task.Version, "baseInstanceId": task.InstanceID,
			"patch": M{"task": M{"id": id, "set": set}},
		}, status)
	}
	save("missing", uuid.NewString(), M{"checked": true}, 409)
	for _, set := range []M{{}, {"id": uuid.NewString()}, {"taskDate": "2027-02-29"}, {"taskState": "unknown"}, {"checked": 1}} {
		save("invalid", task.ID, set, 400)
	}
	save("done", task.ID, M{"checked": true}, 200)
	save("done", task.ID, M{"checked": true}, 200)
	save("stale", task.ID, M{"checked": false}, 409)
	got := list()
	if got.Version != 2 || got.ID != task.ID || !got.Checked || got.TaskState != "doing" || got.TaskDate != "2028-02-29" || got.Text != "原有文字" {
		t.Fatal("unexpected task changes", got)
	}
}
