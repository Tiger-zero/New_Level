package server

import (
	"testing"
	"time"
)

func TestTaskPlanning(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	attrs := M{"checked": false, "taskState": "doing", "taskDate": "2028-02-29"}
	task := M{"type": "taskItem", "attrs": attrs, "content": []M{{"type": "paragraph"}}}
	doc := M{"type": "doc", "content": []M{{"type": "taskList", "content": []M{task}}}}
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "续签", "doc": doc}, 201))
	get := func() taskResult {
		return parsePageResult[[]taskResult](t, c.call(t, "GET", "tasks", nil, 200))[0]
	}
	count := func(c pagesClient) int {
		return parsePageResult[map[string]int](t, c.call(t, "GET", "tasks/reminders", nil, 200))["count"]
	}
	result := get()
	if result.TaskState != "doing" || result.TaskDate != "2028-02-29" {
		t.Fatal(result)
	}
	reminder := "tasks/" + result.ID + "/reminder"
	past := time.Date(2020, 1, 1, 8, 0, 0, 0, time.FixedZone("CST", 8*3600))
	body := M{"pageId": page.ID, "remindAt": past}
	other.call(t, "PUT", reminder, body, 404)
	c.call(t, "PUT", reminder, body, 200)
	c.call(t, "PUT", reminder, body, 200)
	if got := get(); count(c) != 1 || count(other) != 0 || got.RemindAt == nil || !got.RemindAt.Equal(past) {
		t.Fatal(got)
	}
	c.call(t, "PUT", reminder, M{"pageId": page.ID, "remindAt": nil}, 409)
	path := "pages/" + page.ID
	current := parsePageResult[pageSnapshot](t, c.call(t, "GET", path, nil, 200))
	root := parsePageResult[editorNode](t, current.Doc)
	attrs = root.Content[0].Content[0].Attrs
	save := M{"baseVersion": 1, "baseInstanceId": current.InstanceID, "key": "cancel", "doc": root}
	delete(attrs, "taskState")
	delete(attrs, "taskDate")
	c.call(t, "PUT", path+"/content", save, 400)
	attrs["taskState"], attrs["taskDate"] = "bad", ""
	c.call(t, "PUT", path+"/content", save, 400)
	attrs["taskState"], attrs["taskDate"] = "cancelled", "2025-02-29"
	c.call(t, "PUT", path+"/content", save, 400)
	attrs["taskDate"] = ""
	c.call(t, "PUT", path+"/content", save, 200)
	if got := get(); count(c) != 0 || got.RemindAt != nil || got.TaskState != "cancelled" || got.TaskDate != "" {
		t.Fatal(got)
	}
	c.call(t, "PUT", reminder, body, 409)
}
