package server

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestBackupIntegrityAndExpiry(t *testing.T) {
	ctx := t.Context()
	s := backupStore{root: t.TempDir()}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	id, instance := "test-backup", uuid.NewString()
	dir := filepath.Join(s.root, id)
	check(os.Mkdir(dir, 0700))
	data := []byte("data")
	sha := fmt.Sprintf("%x", sha256.Sum256(data))
	blob := backupAsset{sha, int64(len(data))}
	loc := filepath.Join(dir, "assets", blob.path())
	check(os.MkdirAll(filepath.Dir(loc), 0700))
	check(os.WriteFile(loc, data, 0600))
	dump := filepath.Join(dir, "database.dump")
	check(os.WriteFile(dump, data, 0600))
	m := backupManifest{Format: backupFormat, PostgresVersion: postgresVersion, ID: id, CreatedAt: time.Now().UTC(), InstanceID: instance, Automatic: true, DatabaseHash: sha, Assets: []backupAsset{blob}}
	hash, err := writeManifest(dir, m)
	check(err)
	// Even a self-consistent checksum cannot make an incompatible dump safe.
	manifestFile, sumFile := filepath.Join(dir, "manifest.json"), filepath.Join(dir, "manifest.sha256")
	manifest, err := os.ReadFile(manifestFile)
	check(err)
	for _, invalid := range []string{
		strings.Replace(string(manifest), `"format":4`, `"format":3`, 1),
		strings.Replace(string(manifest), `"postgresVersionNum":180007,`, "", 1),
		strings.Replace(string(manifest), `"postgresVersionNum":180007`, `"postgresVersionNum":170006`, 1),
		strings.Replace(string(manifest), `"postgresVersionNum":180007`, `"postgresVersionNum":"invalid"`, 1),
	} {
		check(os.WriteFile(manifestFile, []byte(invalid), 0600))
		check(os.WriteFile(sumFile, []byte(fmt.Sprintf("%x\n", sha256.Sum256([]byte(invalid)))), 0600))
		if _, err = s.verify(ctx, id, ""); !errors.Is(err, errInvalidPackage) {
			t.Fatal("accepted invalid backup format or database version", err)
		}
	}
	check(os.WriteFile(manifestFile, manifest, 0600))
	check(os.WriteFile(sumFile, []byte(hash+"\n"), 0600))
	if _, err = s.inspect("../escape"); !errors.Is(err, errInvalidBackupID) {
		t.Fatal("accepted invalid ID", err)
	}
	items, err := s.list(ctx)
	check(err)
	if len(items) != 1 || items[0].Assets != 1 || items[0].Bytes != 8 || !items[0].Automatic {
		t.Fatalf("unexpected list: %#v", items)
	}
	check(os.WriteFile(loc, []byte("fake"), 0600))
	if _, err = s.verify(ctx, id, hash); !errors.Is(err, errInvalidPackage) {
		t.Fatal("accepted same-size corrupt file", err)
	}
	check(os.Remove(loc))
	check(os.Symlink(dump, loc))
	if _, err = s.verify(ctx, id, hash); !errors.Is(err, errInvalidPackage) {
		t.Fatal("accepted symlink", err)
	}
	check(os.Remove(loc))
	check(os.WriteFile(loc, data, 0600))

	if err = s.expire(ctx, id, uuid.NewString(), hash); err == nil {
		t.Fatal("deleted another installation's package")
	}
	if err = s.expire(ctx, id, instance, sha); err == nil {
		t.Fatal("deleted a package not matching the journal")
	}
	unknown := filepath.Join(dir, "note.txt")
	check(os.WriteFile(unknown, data, 0600))
	if err = s.expire(ctx, id, instance, hash); err == nil {
		t.Fatal("deleted an unknown file")
	}
	check(os.Remove(unknown))
	check(s.expire(ctx, id, instance, hash))
	if _, err = s.inspect(id); !errors.Is(err, errMissingPackage) {
		t.Fatal("failed to expire valid package", err)
	}
}

func backupSQL(t *testing.T, a *App, sql string, args ...any) {
	t.Helper()
	if _, err := a.db.Exec(t.Context(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func TestBackupSessionReleasesLocksBeforeReturn(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	// A following request can use an already-connected pool session immediately.
	probe, err := a.db.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Release()
	check := func(available bool) {
		t.Helper()
		var job, writes bool
		err := probe.QueryRow(ctx, "SELECT pg_try_advisory_xact_lock(792616), pg_try_advisory_xact_lock(792614)").Scan(&job, &writes)
		if err != nil || job != available || writes != available {
			t.Fatalf("want available=%v, job=%v writes=%v: %v", available, job, writes, err)
		}
	}
	for _, result := range []error{nil, errMissingPackage} {
		err := a.backupSession(ctx, true, func(*pgx.Conn) error {
			check(false)
			return result
		})
		if !errors.Is(err, result) {
			t.Fatal(err)
		}
		check(true)
	}
}

func TestBackupAPI(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	admin, other := strings.Repeat("a", 64), strings.Repeat("b", 64)
	for _, token := range []string{admin, other} {
		backupSQL(t, a, `WITH added AS (INSERT INTO users(username,password_hash) VALUES($1,'test') RETURNING id)
            INSERT INTO auth_sessions(token_hash,user_id,expires_at) SELECT $2,id,now()+interval '1 day' FROM added`, token, sessionDigest(token))
	}
	mux := http.NewServeMux()
	a.registerBackups(mux)
	call := func(token, method, path, body string, status int) string {
		t.Helper()
		r := httptest.NewRequest(method, "/api/backups"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.AddCookie(&http.Cookie{Name: sessionName, Value: token})
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s: want %d, got %d: %s", method, path, status, w.Code, w.Body)
		}
		return w.Body.String()
	}
	for _, route := range []struct{ method, path string }{{"GET", ""}, {"GET", "/status"}, {"POST", ""}, {"POST", "/unknown/verify"}, {"PUT", ""}} {
		call(other, route.method, route.path, "", 403)
	}
	if got := call(admin, "GET", "", "", 200); !strings.Contains(got, `"last":null`) || !strings.Contains(got, `"items":[]`) {
		t.Fatal(got)
	}
	for _, body := range []string{
		`{"enabled":true,"time":"24:00","keepDays":1,"timeZone":"UTC"}`,
		`{"enabled":true,"time":"12:00","keepDays":366,"timeZone":"UTC"}`,
		`{"enabled":true,"time":"12:00","keepDays":1,"timeZone":"Bad/Zone"}`,
		`{"time":"12:00","keepDays":1,"timeZone":"UTC"}`,
	} {
		call(admin, "PUT", "", body, 400)
	}
	call(admin, "POST", "/unknown/verify", "", 404)
	call(admin, "POST", "/bad%2Fpath/verify", "", 400)
	call(admin, "PUT", "", `{"enabled":true,"time":"00:00","keepDays":1,"timeZone":"UTC"}`, 200)
	if err := a.backupSession(ctx, false, func(_ *pgx.Conn) error {
		call(admin, "POST", "", "", 409)
		call(admin, "PUT", "", `{"enabled":false,"time":"00:00","keepDays":5,"timeZone":"UTC"}`, 409)
		id, err := a.runDueBackup(ctx)
		if id != "" {
			t.Fatal("timer started a second backup")
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestBackupExportRecoveryAndSchedule(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	for _, tool := range []string{"pg_dump", "pg_restore"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("install PostgreSQL client tools for backup tests")
		}
	}
	c := newPagesClient(t, a)
	tocID := uuid.NewString()
	doc := M{"type": "doc", "content": []M{{"type": "tableOfContents", "attrs": M{"id": tocID}}}}
	page := parsePageResult[pageMeta](t, c.call(t, "POST", "pages/today", M{"date": "2028-02-29", "doc": doc}, 201))
	backupSQL(t, a, `UPDATE backup_settings SET enabled=true,scheduled_time='00:00'`)
	// Two attachment records reference one content-addressed file.
	payload := []byte("备份附件")
	sha := fmt.Sprintf("%x", sha256.Sum256(payload))
	src := assetPath(a.assetDir, sha)
	if err := os.MkdirAll(filepath.Dir(src), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, payload, 0600); err != nil {
		t.Fatal(err)
	}
	backupSQL(t, a, `INSERT INTO assets(owner_id,name,mime,size,sha256)
        SELECT id,'test','text/plain',$1,$2 FROM users CROSS JOIN generate_series(1,2)`, len(payload), sha)
	backupSQL(t, a, "ALTER TABLE backup_runs ADD CONSTRAINT reject_running CHECK (finished_at IS NOT NULL)")
	if _, err := a.runDueBackup(ctx); err == nil {
		t.Fatal("journal insertion should have failed")
	}
	backupSQL(t, a, "ALTER TABLE backup_runs DROP CONSTRAINT reject_running")
	id, err := a.runDueBackup(ctx)
	if err != nil || id == "" {
		t.Fatalf("claim should roll back with journal: %s %v", id, err)
	}
	if next, err := a.runDueBackup(ctx); err != nil || next != "" {
		t.Fatal("duplicate daily backup", next, err)
	}
	archive := filepath.Join(a.backupDir, id, "database.dump")
	toc, err := exec.Command("pg_restore", "--list", archive).Output()
	if err != nil || strings.Contains(string(toc), " TABLE DATA public auth_sessions ") || !strings.Contains(string(toc), " TABLE public auth_sessions ") {
		t.Fatal("sessions should be empty after export", err)
	}
	// Simulate loss of the journal update after atomic publication.
	backupSQL(t, a, `UPDATE backup_runs SET finished_at=NULL,ok=false,manifest_hash=NULL`)
	if next, err := a.runDueBackup(ctx); err != nil || next != "" {
		t.Fatal(next, err)
	}
	last, err := a.lastBackup(ctx)
	if err != nil || last == nil || last.ID != id || !last.OK || last.Running || !strings.Contains(last.Message, "中断") {
		t.Fatal("failed reconciliation", last, err)
	}
	// An interrupted run without a complete package must not consume a second
	// attempt, expire old exports or look like a successful backup.
	backupSQL(t, a, `UPDATE backup_runs SET finished_at=now()-interval '8 days';
        INSERT INTO backup_runs(id,instance_id,automatic,started_at,finished_at,ok,message)
        SELECT 'missing',instance_id,true,now(),NULL,false,'备份进行中' FROM backup_settings`)
	if next, err := a.runDueBackup(ctx); err != nil || next != "" {
		t.Fatal(next, err)
	}
	last, err = a.lastBackup(ctx)
	if err != nil || last == nil || last.OK || last.Running || !strings.Contains(last.Message, "立即备份") {
		t.Fatal("missing failure report", last, err)
	}
	if err = a.backupCommand(ctx, []string{"verify", id}); err != nil {
		t.Fatal(err)
	}
	target := testEmptyApp(t)
	target.backupDir = a.backupDir
	if err = target.backupCommand(ctx, []string{"restore", id}); err != nil {
		t.Fatal(err)
	}
	if body, err := os.ReadFile(assetPath(target.assetDir, sha)); err != nil || string(body) != string(payload) {
		t.Fatal("restored attachment does not match", err)
	}
	if count, err := target.reindex(ctx); err != nil || count != 1 {
		t.Fatal("cannot reindex restored document", count, err)
	}
	var dailyID string
	if err = target.db.QueryRow(ctx, "SELECT id FROM pages WHERE daily_date=DATE '2028-02-29'").Scan(&dailyID); err != nil || dailyID != page.ID {
		t.Fatal("restored daily note does not match", dailyID, err)
	}
	var blockType string
	if err = target.db.QueryRow(ctx, "SELECT type FROM blocks WHERE id=$1 AND page_id=$2", tocID, page.ID).Scan(&blockType); err != nil || blockType != "tableOfContents" {
		t.Fatal("restored table of contents does not match", blockType, err)
	}
	if err = target.backupCommand(ctx, []string{"restore", id}); err == nil || !strings.Contains(err.Error(), "数据库非空") {
		t.Fatalf("allowed overwrite: %v", err)
	}
	var sourceID string
	if err = a.db.QueryRow(ctx, "SELECT instance_id FROM backup_settings").Scan(&sourceID); err != nil {
		t.Fatal(err)
	}
	var valid bool
	err = target.db.QueryRow(ctx, `SELECT instance_id<>$1 AND NOT enabled AND attempted_on IS NULL
       AND NOT EXISTS(SELECT * FROM auth_sessions) AND to_regnamespace('thinkflow_restore_in_progress') IS NULL FROM backup_settings`, sourceID).Scan(&valid)
	if err != nil || !valid {
		t.Fatal("restore failed to rotate identity or clear sessions", err)
	}
	backupSQL(t, a, "UPDATE backup_settings SET attempted_on=NULL")
	if next, err := a.runDueBackup(ctx); err != nil || next == "" {
		t.Fatal(next, err)
	}
	if _, err = os.Stat(archive); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("old automatic backup should have expired", err)
	}
}

func TestBackupDueCancellation(t *testing.T) {
	if _, err := exec.LookPath("pg_dump"); err != nil {
		t.Skip("install pg_dump for backup tests")
	}
	a := testApp(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	backupSQL(t, a, `INSERT INTO users(username,password_hash) VALUES('owner','test');
        UPDATE backup_settings SET enabled=true,scheduled_time='00:00'`)
	lock, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(context.Background())
	if _, err = lock.Exec(ctx, "LOCK TABLE assets IN ACCESS EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	worker, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- a.backupCommand(worker, []string{"backup-due"}) }()
	for {
		var dumping bool
		err = a.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks JOIN pg_stat_activity USING(pid)
           WHERE datname=current_database() AND locktype='relation' AND relation='assets'::regclass
           AND application_name='pg_dump' AND mode='AccessShareLock' AND NOT granted)`).Scan(&dumping)
		if err != nil {
			t.Fatal(err)
		}
		if dumping {
			break
		}
		select {
		case err = <-done:
			t.Fatal("backup ended before pg_dump started", err)
		case <-time.After(25 * time.Millisecond):
		}
	}
	stop()
	if err = <-done; err == nil || !strings.Contains(err.Error(), "pg_dump") {
		t.Fatal("missing utility failure diagnostic", err)
	}
	if _, err = lock.Exec(ctx, "SELECT pg_advisory_xact_lock(792616)"); err != nil {
		t.Fatal(err)
	}
	if err = lock.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if next, err := a.runDueBackup(ctx); err != nil || next != "" {
		t.Fatal("unexpected retry after cancellation", next, err)
	}
	last, err := a.lastBackup(ctx)
	if err != nil || last == nil || last.OK || last.Running {
		t.Fatal("missing interrupted job failure", last, err)
	}
}

func TestBackupInterruptedRestoreBlocksStartup(t *testing.T) {
	a := testApp(t)
	ctx := t.Context()
	for _, tool := range []string{"pg_dump", "pg_restore"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("install PostgreSQL client tools for backup tests")
		}
	}
	backupSQL(t, a, `CREATE FUNCTION reject_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION '模拟会话清理失败'; END $$;
       CREATE TRIGGER reject_cleanup BEFORE TRUNCATE ON auth_sessions
       FOR EACH STATEMENT EXECUTE FUNCTION reject_cleanup()`)
	id, err := a.performBackup(ctx, false, "")
	if err != nil {
		t.Fatal(err)
	}
	target := testEmptyApp(t)
	target.backupDir = a.backupDir
	if err = target.backupCommand(ctx, []string{"restore", id}); err == nil || !strings.Contains(err.Error(), "模拟会话清理失败") {
		t.Fatal("expected cleanup failure", err)
	}
	if err = target.migrate(ctx); err == nil || !strings.Contains(err.Error(), "整站恢复未完成") {
		t.Fatal("incomplete restore must block startup", err)
	}
}

// Hold the success receipt open after publication and automatic readback.
// Ordinary writes must pass, but another backup or restore must still fail.
func TestBackupPostPublicationWrites(t *testing.T) {
	if _, err := exec.LookPath("pg_dump"); err != nil {
		t.Skip("install pg_dump for backup tests")
	}
	a := testApp(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	backupSQL(t, a, `INSERT INTO users(username,password_hash) VALUES('owner','test');
	    UPDATE backup_settings SET enabled=true,scheduled_time='00:00';
	    CREATE FUNCTION pause_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
	    BEGIN PERFORM pg_advisory_xact_lock(792640); RETURN NEW; END $$;
	    CREATE TRIGGER pause_receipt BEFORE UPDATE ON backup_runs
	    FOR EACH ROW WHEN (NEW.ok) EXECUTE FUNCTION pause_receipt()`)
	block, err := a.db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer block.Rollback(context.Background())
	if _, err = block.Exec(ctx, "SELECT pg_advisory_xact_lock(792640)"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	worker, stop := context.WithCancel(ctx)
	defer stop()
	go func() { _, err := a.runDueBackup(worker); done <- err }()
	for {
		var waiting bool
		err = a.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks
		      WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
		      AND locktype='advisory' AND objid=792640 AND NOT granted)`).Scan(&waiting)
		if err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err = <-done:
			t.Fatal("backup did not reach receipt", err)
		case <-time.After(20 * time.Millisecond):
		}
	}
	if err := a.write(ctx, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, "UPDATE users SET username='after'")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = a.performBackup(ctx, false, ""); !errors.Is(err, errBackupBusy) {
		t.Fatal("concurrent backup", err)
	}
	if err = a.backupCommand(ctx, []string{"restore", "missing"}); !errors.Is(err, errBackupBusy) {
		t.Fatal("concurrent restore", err)
	}

	// Cancellation before journaling must preserve the immutable package
	// for the existing reconciliation path, without retrying or expiring.
	stop()
	if err = <-done; err == nil {
		t.Fatal("cancelled backup reported success")
	}
	if err = block.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	// A cancelled pgx connection may finish closing asynchronously.
	if _, err = a.db.Exec(ctx, "SELECT pg_advisory_xact_lock(792616)"); err != nil {
		t.Fatal(err)
	}
	if next, err := a.runDueBackup(ctx); err != nil || next != "" {
		t.Fatal("unexpected retry", next, err)
	}
	last, err := a.lastBackup(ctx)
	if err != nil || last == nil || !last.OK || last.Running {
		t.Fatal("failed reconciliation", last, err)
	}
	if _, err = exec.LookPath("pg_restore"); err != nil {
		t.Skip("install pg_restore for restore test")
	}
	target := testEmptyApp(t)
	target.backupDir = a.backupDir
	if err = target.backupCommand(ctx, []string{"restore", last.ID}); err != nil {
		t.Fatal(err)
	}
	var original, compressed bool
	err = target.db.QueryRow(ctx, `SELECT (SELECT username FROM users)='owner',
	    (SELECT attcompression='l' FROM pg_attribute WHERE attrelid='page_versions'::regclass AND attname='doc')
	    = (SELECT 'lz4'=ANY(enumvals) FROM pg_settings WHERE name='default_toast_compression')`).Scan(&original, &compressed)
	if err != nil || !original || !compressed {
		t.Fatal("restore changed snapshot or compression policy", err)
	}
}
