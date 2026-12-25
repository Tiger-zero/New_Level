package server

import (
	"fmt"
	"os/exec"
	"testing"

	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/google/uuid"
)

// Older backups contain the old blocks table and may have committed edits
// in live_documents.pending. Restoring must not checkpoint into the old schema.
func TestRestorePendingLiveV005(t *testing.T) {
	a := testEmptyApp(t)
	ctx := t.Context()
	for _, tool := range []string{"pg_dump", "pg_restore"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("install PostgreSQL client tools for backup tests")
		}
	}
	backupSQL(t, a, "CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
	for _, name := range []string{"001_thinkflow.sql", "002_daily_pages.sql", "003_shares.sql", "004_feedback.sql", "005_collaboration.sql"} {
		sql, err := migrations.SQL.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		backupSQL(t, a, string(sql))
		backupSQL(t, a, "INSERT INTO schema_migrations(name) VALUES($1)", name)
	}
	backupSQL(t, a, "INSERT INTO users(username,password_hash) VALUES('legacy','test')")
	page, linked, paragraph := uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, id := range []string{page, linked} {
		initial := fmt.Sprintf(`{"type":"doc","content":[{"type":"paragraph","attrs":{"id":"%s"}}]}`, uuid.NewString())
		backupSQL(t, a, `WITH created AS (
			INSERT INTO pages(id,owner_id,title,position) SELECT $1,id,'旧页面',1 FROM users RETURNING id
		) INSERT INTO page_versions(page_id,version,doc) SELECT id,1,$2 FROM created`, id, initial)
	}
	pending := fmt.Sprintf(`{"type":"doc","content":[
		{"type":"paragraph","attrs":{"id":"%s"},"content":[
			{"type":"text","text":"最后的协作修改","marks":[{"type":"link","attrs":{"href":"/p/%s"}}]}
		]}
	]}`, paragraph, linked)
	backupSQL(t, a, `INSERT INTO live_documents(page_id,seq,state,pending,guest) VALUES($1,1,'state',$2,true)`, page, pending)
	backupSQL(t, a, `INSERT INTO blocks(id,page_id,type,body,ordinal) VALUES($1,$2,'paragraph','最后的协作修改',1)`, paragraph, page)
	id, err := a.performBackup(ctx, false, "")
	if err != nil {
		t.Fatal(err)
	}
	target := testEmptyApp(t)
	target.backupDir = a.backupDir
	if err = target.backupCommand(ctx, []string{"restore", id}); err != nil {
		t.Fatal(err)
	}
	if err = target.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	var valid bool
	err = target.db.QueryRow(ctx, `
		SELECT p.head_version=2 AND v.guest AND v.doc=$2::jsonb
		  AND b.linked_pages=ARRAY[$3::uuid] AND NOT b.task_done
		  AND NOT EXISTS(SELECT FROM live_documents)
		  AND to_regnamespace('thinkflow_restore_in_progress') IS NULL
		FROM pages p JOIN page_versions v ON (v.page_id,v.version)=(p.id,p.head_version)
		JOIN blocks b ON b.page_id=p.id WHERE p.id=$1`, page, pending, linked).Scan(&valid)
	if err != nil || !valid {
		t.Fatal("pending edit must survive migration and checkpoint", err)
	}
}
