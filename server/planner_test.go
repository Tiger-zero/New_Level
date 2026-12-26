package server

import (
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/google/uuid"
)

func TestDailyPreferences(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	root := c.create(t, "日志", nil)
	anchor := uuid.NewString()
	template := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "我的模板", "doc": M{"type": "doc", "content": []M{
		{"type": "heading", "attrs": M{"level": 2, "id": anchor}, "content": []M{{"type": "text", "text": "今日记录"}}},
		{"type": "paragraph", "content": []M{{"type": "text", "text": "回到标题", "marks": []M{{"type": "link", "attrs": M{"href": "#b-" + anchor}}}}}},
	}}}, 201))
	const path = "daily-settings"
	prefs := M{"parentId": root, "templateId": template.ID}
	other.call(t, "PUT", path, prefs, 400)
	c.call(t, "PUT", path, prefs, 200)
	current := parsePageResult[dailyPreferences](t, c.call(t, "GET", path, nil, 200))
	if current.ParentID == nil || *current.ParentID != root || current.TemplateID == nil || *current.TemplateID != template.ID {
		t.Fatal(current)
	}
	body := M{"date": "2031-05-05", "doc": json.RawMessage(defaultDoc)}
	var wg sync.WaitGroup
	var results [2]*httptest.ResponseRecorder
	for i := range results {
		wg.Go(func() { results[i] = c.request("POST", "pages/today", body) })
	}
	wg.Wait()
	if results[0].Code+results[1].Code != 401 {
		t.Fatal(results[0].Body, results[1].Body)
	}
	date := parsePageResult[pageMeta](t, results[0].Body.Bytes())
	if date.ParentID == nil || *date.ParentID != root || date.ID != parsePageResult[pageMeta](t, results[1].Body.Bytes()).ID {
		t.Fatal(date)
	}
	first := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+date.ID, nil, 200))
	content := parsePageResult[editorNode](t, first.Doc).Content
	id := content[0].Attrs["id"].(string)
	if id == anchor || content[1].Content[0].Marks[0].Attrs["href"] != "#b-"+id {
		t.Fatal(content)
	}
	c.call(t, "DELETE", "pages/"+template.ID, nil, 200)
	c.call(t, "PUT", path, prefs, 400)
	today := parsePageResult[pageMeta](t, c.call(t, "POST", "pages/today", body, 200))
	if today.ID != date.ID || today.Version != 1 {
		t.Fatal(today)
	}
	body["date"] = "2031-05-06"
	next := parsePageResult[pageMeta](t, c.call(t, "POST", "pages/today", body, 201))
	snapshot := parsePageResult[pageSnapshot](t, c.call(t, "GET", "pages/"+next.ID, nil, 200))
	if len(snapshot.Outline) > 0 || snapshot.ParentID == nil || *snapshot.ParentID != root {
		t.Fatal(snapshot)
	}
	c.call(t, "DELETE", "pages/"+root, nil, 200)
	body["date"] = "2031-05-07"
	if got := parsePageResult[pageMeta](t, c.call(t, "POST", "pages/today", body, 201)); got.ParentID != nil {
		t.Fatal(got)
	}
}

func TestTaskSummary(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	child := M{"type": "taskItem", "attrs": M{"checked": true}, "content": []M{{"type": "paragraph", "content": []M{{"type": "text", "text": "子任务"}}}}}
	parent := M{"type": "taskItem", "content": []M{
		{"type": "paragraph", "content": []M{{"type": "text", "text": "父任务"}}},
		{"type": "taskList", "content": []M{child}},
	}}
	doc := M{"type": "doc", "content": []M{{"type": "taskList", "content": []M{parent}}}}
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "检查表", "doc": doc}, 201))
	tasks := func(c pagesClient) []taskResult {
		return parsePageResult[[]taskResult](t, c.call(t, "GET", "tasks", nil, 200))
	}
	first := tasks(c)
	if len(first) != 2 || first[0].Text != "父任务" || first[0].Checked || first[1].Text != "子任务" || !first[1].Checked || len(tasks(other)) != 0 {
		t.Fatal(first)
	}
	path := "pages/" + page.ID
	current := parsePageResult[pageSnapshot](t, c.call(t, "GET", path, nil, 200))
	root := parsePageResult[editorNode](t, current.Doc)
	root.Content[0].Content[0].Attrs["checked"] = true
	body := M{"baseVersion": 1, "baseInstanceId": current.InstanceID, "key": "done", "doc": root}
	c.call(t, "PUT", path+"/content", body, 200)
	if got := tasks(c); !got[0].Checked || got[0].ID != first[0].ID || got[1].ID != first[1].ID {
		t.Fatal(got)
	}
	c.call(t, "DELETE", path, nil, 200)
	if len(tasks(c)) != 0 {
		t.Fatal("trashed tasks")
	}
	c.call(t, "POST", path+"/restore", nil, 200)
	if len(tasks(c)) != 2 {
		t.Fatal("missing restored tasks")
	}
	// Re-run the migration against an existing task index.
	_, err := a.db.Exec(t.Context(), `DELETE FROM schema_migrations WHERE name='007_planner.sql';
	    ALTER TABLE users DROP COLUMN daily_parent_id, DROP COLUMN daily_template_id;
	    DROP INDEX blocks_tasks; ALTER TABLE blocks DROP COLUMN task_done`)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got := tasks(c); !got[0].Checked || !got[1].Checked {
		t.Fatal(got)
	}
}

func TestTaskSearchFullFirstParagraph(t *testing.T) {
	a := testApp(t)
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	paragraph := func(text string) M {
		return M{"type": "paragraph", "content": []M{{"type": "text", "text": text}}}
	}
	prefix := "📦" + strings.Repeat("甲", 297) + "报销"
	label := prefix + "凭证" + strings.Repeat("乙", 900) + "Plan_50%核对" + strings.Repeat("丙", 300)
	child := M{"type": "taskItem", "content": []M{paragraph("子任务")}}
	parent := M{"type": "taskItem", "content": []M{
		paragraph(label), {"type": "taskList", "content": []M{child}},
	}}
	doc := M{"type": "doc", "content": []M{{"type": "taskList", "content": []M{parent}}}}
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "财务", "doc": doc}, 201))
	search := func(client pagesClient, term string) []taskResult {
		return parsePageResult[[]taskResult](t, client.call(t, "GET", "tasks?q="+url.QueryEscape(term), nil, 200))
	}
	all := search(c, " ")
	if len(all) != 2 || all[0].Text != prefix || all[0].Excerpt != "" {
		t.Fatal(all)
	}
	for _, term := range []string{"报销凭证", "plan_50%核对"} {
		got := search(c, " "+term+" ")
		if len(got) != 1 || got[0].ID != all[0].ID || got[0].Text != prefix ||
			!strings.Contains(strings.ToLower(got[0].Excerpt), term) || utf8.RuneCountInString(got[0].Excerpt) > 161 {
			t.Fatal(term, got)
		}
	}
	if got := search(c, "财务"); len(got) != 2 || got[0].Excerpt != "" {
		t.Fatal(got)
	}
	for _, term := range []string{"报", "销", "凭", "财务 📦"} {
		if got := search(c, term); len(got) != 1 || got[0].ID != all[0].ID {
			t.Fatal(term, got)
		}
	}
	if got := search(c, "子任务"); len(got) != 1 || got[0].ID != all[1].ID {
		t.Fatal(got)
	}
	if len(search(c, "Plan%核对")) != 0 || len(search(other, "报销凭证")) != 0 {
		t.Fatal("expected literal matches in the current workspace only")
	}
	c.call(t, "DELETE", "pages/"+page.ID, nil, 200)
	if len(search(c, "凭证")) != 0 {
		t.Fatal("deleted task returned")
	}
}
