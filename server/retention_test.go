package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestRetentionValidation(t *testing.T) {
	for _, p := range []string{
		`{"fullHours":1}`, `{"hourlyDays":1}`, `{"fullHours":0,"hourlyDays":1}`,
		`{"fullHours":721,"hourlyDays":365}`, `{"fullHours":1,"hourlyDays":366}`,
		`{"fullHours":25,"hourlyDays":1}`, `{"fullHours":24,"hourlyDays":0}`,
	} {
		var input retentionInput
		if err := json.Unmarshal([]byte(p), &input); err != nil {
			t.Fatal(err)
		}
		if _, err := input.periods(true); err == nil {
			t.Errorf("accepted policy %s", p)
		}
	}
	for _, pair := range [][2]int{{1, 1}, {24, 1}, {720, 365}} {
		p := retentionInput{FullHours: &pair[0], HourlyDays: &pair[1]}
		if _, err := p.periods(true); err != nil {
			t.Errorf("valid policy %v: %v", pair, err)
		}
	}
}

func TestRetentionHistory(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := a.db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	// A NAS with a non-UTC clock still uses UTC hour and date boundaries.
	name := pgx.Identifier{a.db.Config().ConnConfig.Database}
	exec("ALTER DATABASE " + name.Sanitize() + " SET timezone='Asia/Shanghai'")
	a.db.Reset()
	c, other := newPagesClient(t, a), newPagesClient(t, a)
	a.registerRetention(c.mux)
	a.registerRetention(other.mux)
	page := parsePageResult[pageSnapshot](t, c.call(t, "POST", "pages", M{"title": "手册"}, 201))
	base := "pages/" + page.ID
	history := base + "/history"
	var asset string
	err := a.db.QueryRow(ctx, `INSERT INTO assets(owner_id,name,mime,size,sha256)
      SELECT owner_id,'note','text/plain',1,repeat('0',64) FROM pages WHERE id=$1 RETURNING id`, page.ID).Scan(&asset)
	if err != nil {
		t.Fatal(err)
	}
	save := func(n int) M {
		block := M{"type": "paragraph", "content": []M{{"type": "text", "text": fmt.Sprintf("正文%d", n)}}}
		if n == 4 {
			block = M{"type": "attachment", "attrs": M{"assetId": asset, "name": "note"}}
		}
		return M{"baseVersion": n - 1, "baseInstanceId": page.InstanceID, "key": fmt.Sprintf("save-%d", n),
			"doc": M{"type": "doc", "content": []M{block}}}
	}
	restore := M{"baseVersion": 4, "baseInstanceId": page.InstanceID, "key": "restore-5"}
	for n := 2; n <= 8; n++ {
		if n == 5 {
			c.call(t, "POST", history+"/1/restore", restore, 200)
		} else {
			c.call(t, "PUT", base+"/content", save(n), 200)
		}
	}
	// v1-v3 are in one UTC day. v4 and v5 share a timestamp, so v5 wins
	// that hour. v6 is in a separate hour. v7 and v8 are in the full window.
	exec(`UPDATE page_versions SET created_at=(date_trunc('day',now() AT TIME ZONE 'UTC')+
      CASE version WHEN 1 THEN interval '-40 days 03:00'
                   WHEN 2 THEN interval '-40 days 04:00'
                   WHEN 3 THEN interval '-40 days 22:00'
                   WHEN 6 THEN interval '-3 days 12:00'
                   ELSE interval '-3 days 11:00' END) AT TIME ZONE 'UTC'
       WHERE page_id=$1 AND version<=6`, page.ID)
	versions := func(query string, want ...int) {
		t.Helper()
		rows := parsePageResult[[]versionSummary](t, c.call(t, "GET", history+query, nil, 200))
		got := make([]int, len(rows))
		for i, v := range rows {
			got[i] = v.Version
		}
		if !slices.Equal(got, want) {
			t.Fatalf("history %s: got %v, want %v", query, got, want)
		}
	}
	preview := func(body M) impact {
		t.Helper()
		return parsePageResult[impact](t, c.call(t, "POST", "retention/preview", body, 200))
	}
	policy := func(client pagesClient) retentionPolicy {
		t.Helper()
		return parsePageResult[retentionPolicy](t, client.call(t, "GET", "retention", nil, 200))
	}
	const run = "retention/run"
	defaults := retentionPolicy{FullHours: 24, HourlyDays: 30}
	if policy(c) != defaults {
		t.Fatal("updates must be opt-in")
	}
	for _, bad := range []M{
		{"enabled": 1, "fullHours": 24, "hourlyDays": 30},
		{"enabled": true, "fullHours": 24, "hourlyDays": 1.5},
		{"enabled": false, "fullHours": 25, "hourlyDays": 1},
	} {
		c.call(t, "PUT", "retention", bad, 400)
	}
	c.call(t, "POST", "retention/preview", M{"fullHours": 1}, 400)
	c.call(t, "POST", run, M{}, 400)
	c.call(t, "POST", run, M{"confirm": "true"}, 400)
	if preview(M{}).Count != 3 || preview(M{"fullHours": 24, "hourlyDays": 1}).Count != 4 || policy(c) != defaults {
		t.Fatal("preview must be side-effect free and respect UTC buckets")
	}
	c.call(t, "POST", run, M{"confirm": true, "fullHours": 24, "hourlyDays": 1}, 409)
	versions("", 8, 7, 6, 5, 4, 3, 2, 1)

	c.call(t, "PATCH", history+"/2", M{"pinned": true}, 200)
	c.call(t, "PATCH", history+"/3", M{"pinned": "false"}, 400)
	other.call(t, "PATCH", history+"/2", M{"pinned": false}, 404)
	c.call(t, "PATCH", history+"/100", M{"pinned": true}, 404)
	if !parsePageResult[versionSummary](t, c.call(t, "GET", history+"/2", nil, 200)).Pinned {
		t.Fatal("missing pin")
	}
	if parsePageResult[impact](t, other.call(t, "POST", "retention/preview", M{}, 200)) != (impact{}) {
		t.Fatal("preview leaked another account")
	}
	c.call(t, "DELETE", base, nil, 200)
	c.call(t, "PATCH", history+"/2", M{"pinned": false}, 404)
	if parsePageResult[impact](t, c.call(t, "POST", run, M{"confirm": true}, 200)) != (impact{}) {
		t.Fatal("pruned trashed page")
	}
	c.call(t, "POST", base+"/restore", nil, 200)
	versions("?limit=2", 8, 7)
	versions("?before=7&limit=2", 6, 5)
	c.call(t, "GET", history+"?before=0", nil, 400)

	usage := func(client pagesClient) impact {
		t.Helper()
		return parsePageResult[struct{ Usage impact }](t, client.call(t, "POST", "retention/preview", M{}, 200)).Usage
	}
	totalSize := usage(c)
	if totalSize.Count != 8 || totalSize.Bytes <= 0 || usage(other) != (impact{}) {
		t.Fatal("incorrect or cross-account capacity", totalSize)
	}
	estimate := preview(M{})
	if estimate.Count != 2 || estimate.Bytes <= 0 {
		t.Fatal(estimate)
	}
	if err := a.dueRetention(ctx); err != nil {
		t.Fatal(err)
	}
	versions("", 8, 7, 6, 5, 4, 3, 2, 1)

	// Concurrent confirmations must not both report the same deletion.
	var wg sync.WaitGroup
	var responses [2]*httptest.ResponseRecorder
	for i, body := range []M{{"confirm": true, "fullHours": 24, "hourlyDays": 30}, {"confirm": true}} {
		wg.Go(func() { responses[i] = c.request("POST", run, body) })
	}
	wg.Wait()
	var total impact
	for _, res := range responses {
		if res.Code != 200 {
			t.Fatal(res.Body)
		}
		got := parsePageResult[impact](t, res.Body.Bytes())
		if got != estimate && got != (impact{}) {
			t.Fatal(got)
		}
		total.Count += got.Count
		total.Bytes += got.Bytes
	}
	if after := usage(c); after.Count != totalSize.Count-total.Count || after.Bytes != totalSize.Bytes-total.Bytes {
		t.Fatalf("usage should reflect just the removed snapshots: %+v", after)
	}
	if total != estimate {
		t.Fatalf("actual %+v vs preview %+v", total, estimate)
	}
	versions("", 8, 7, 6, 5, 3, 2)
	var linked, exists bool
	err = a.db.QueryRow(ctx, `SELECT EXISTS(SELECT FROM version_assets WHERE page_id=$1),
       EXISTS(SELECT FROM assets WHERE id=$2)`, page.ID, asset).Scan(&linked, &exists)
	if err != nil || linked || !exists {
		t.Fatalf("only old links should be pruned: linked=%v exists=%v err=%v", linked, exists, err)
	}
	c.call(t, "GET", history+"/4", nil, 404)
	checkConflict := func(raw json.RawMessage, which string) {
		t.Helper()
		var reply struct {
			Message string
			pageSnapshot
		}
		if err := json.Unmarshal(raw, &reply); err != nil {
			t.Fatal(err)
		}
		current := parsePageResult[pageSnapshot](t, c.call(t, "GET", base, nil, 200))
		if reply.Version != 8 || reply.InstanceID != page.InstanceID || !bytes.Equal(reply.Doc, current.Doc) || !strings.Contains(reply.Message, which+" 已被清理") {
			t.Fatalf("lost receipt %s: %s", which, raw)
		}
	}
	checkConflict(c.call(t, "PUT", base+"/content", save(4), 409), "v4")
	changed := save(4)
	changed["doc"] = save(5)["doc"]
	c.call(t, "PUT", base+"/content", changed, 400)

	enabled := M{"enabled": true, "fullHours": 24, "hourlyDays": 1}
	c.call(t, "PUT", "retention", enabled, 200)
	if policy(other) != defaults {
		t.Fatal("policy change affected another account")
	}
	var results [2]error
	for i := range results {
		wg.Go(func() { results[i] = a.dueRetention(ctx) })
	}
	wg.Wait()
	for _, err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	versions("", 8, 7, 6, 3, 2)
	// Both the restored version and its source are now gone. Replaying
	// the request must trigger conflict review, never a new write.
	checkConflict(c.call(t, "POST", history+"/1/restore", restore, 409), "v5")
	c.call(t, "PATCH", history+"/2", M{"pinned": false}, 200)
	if err := a.dueRetention(ctx); err != nil {
		t.Fatal(err)
	}
	if preview(M{}).Count != 1 {
		t.Fatal("automatic cooldown was ignored")
	}
	// A backwards wall-clock correction cannot prune the current head.
	exec(`UPDATE page_versions SET created_at=(date_trunc('day',now() AT TIME ZONE 'UTC')+
      CASE version WHEN 8 THEN interval '-40 days 01:00' ELSE interval '-40 days 12:00' END) AT TIME ZONE 'UTC'
      WHERE page_id=$1 AND version IN (7,8)`, page.ID)
	exec(`UPDATE users SET retention_next_run=now() WHERE id=(SELECT owner_id FROM pages WHERE id=$1)`, page.ID)
	if err := a.dueRetention(ctx); err != nil {
		t.Fatal(err)
	}
	versions("", 8, 6, 3)
	c.call(t, "PUT", "retention", M{"enabled": false, "fullHours": 24, "hourlyDays": 30}, 200)
	if policy(c) != defaults {
		t.Fatal("failed to disable retention")
	}
}
