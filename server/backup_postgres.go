package server

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"

	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/jackc/pgx/v5"
)

func (a *App) backupStorage() backupStore {
	return backupStore{root: a.backupDir, assets: a.assetDir}
}

// The session-level advisory locks belong to a dedicated connection, so a
// failed rollback or a cancelled request can never leak them into the pool.
var errBackupBusy = errors.New("已有备份或校验任务在运行，请稍后重试")

func (a *App) backupSession(ctx context.Context, maintenance bool, fn func(*pgx.Conn) error) error {
	conn, err := pgx.Connect(ctx, a.databaseURL)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	var acquired bool
	if err = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(792616)").Scan(&acquired); err != nil {
		return err
	}
	if !acquired {
		return errBackupBusy
	}
	// Close sends Terminate without waiting for PostgreSQL to release locks.
	// On this dedicated session, release both job and maintenance locks before
	// a subsequent request can see a spurious conflict. Close remains the
	// fallback for a broken connection or an aborted transaction.
	defer func() {
		release, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, _ = conn.Exec(release, "SELECT pg_advisory_unlock_all()")
	}()
	if maintenance {
		if _, err = conn.Exec(ctx, "SELECT pg_advisory_lock(792614)"); err != nil {
			return err
		}
	}
	return fn(conn)
}

// Keep passwords out of arguments and diagnostics. Preserve the URI's
// connection options, including sslmode, for both client utilities.
func (a *App) pgTool(ctx context.Context, program string, args ...string) error {
	uri, err := url.Parse(a.databaseURL)
	if err != nil || (uri.Scheme != "postgres" && uri.Scheme != "postgresql") {
		return errors.New("备份需要 PostgreSQL 连接地址")
	}
	password, _ := uri.User.Password()
	if uri.User != nil {
		uri.User = url.User(uri.User.Username())
	}
	query := uri.Query()
	if query.Has("password") {
		password = query.Get("password")
		query.Del("password")
		uri.RawQuery = query.Encode()
	}
	cmd := exec.CommandContext(ctx, program, append([]string{"--dbname", uri.String(), "--no-password"}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "PGPASSWORD=" + password}
	// pg_restore can echo failed SQL and COPY rows, including private data.
	// Leave stderr disconnected and report the tool and exit status only.
	if err = cmd.Run(); err != nil {
		return fmt.Errorf("%s 失败: %w", program, err)
	}
	return nil
}

func listBackupAssets(ctx context.Context, db DBTX) ([]backupAsset, error) {
	rows, err := db.Query(ctx, "SELECT DISTINCT sha256,size FROM assets ORDER BY sha256,size")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	assets := []backupAsset{}
	for rows.Next() {
		var a backupAsset
		if err = rows.Scan(&a.SHA256, &a.Size); err != nil {
			return nil, err
		}
		if !backupHashPattern.MatchString(a.SHA256) || a.Size < 0 ||
			(len(assets) > 0 && assets[len(assets)-1].SHA256 == a.SHA256) {
			return nil, errInvalidPackage
		}
		assets = append(assets, a)
	}
	return assets, rows.Err()
}

// The manifest and database dump have to observe exactly the same committed
// assets. Only rename the staging directory after all files are durable.
func (a *App) createBackup(ctx context.Context, conn *pgx.Conn, id, instance string, auto bool) (string, error) {
	if !backupIDPattern.MatchString(id) {
		return "", errInvalidBackupID
	}
	s := a.backupStorage()
	if err := os.MkdirAll(s.root, 0700); err != nil {
		return "", err
	}
	if err := backupDir(s.root); err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp(s.root, ".incomplete-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	tx, err := conn.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return "", err
	}
	defer tx.Rollback(context.Background())
	var snapshot string
	if err = tx.QueryRow(ctx, "SELECT pg_export_snapshot()").Scan(&snapshot); err != nil {
		return "", err
	}
	archive := filepath.Join(dir, "database.dump")
	if err = a.pgTool(ctx, "pg_dump", "--format=custom", "--no-owner", "--no-acl",
		// The restore host may be built without the source's TOAST codec.
		"--no-toast-compression", "--exclude-table-data=public.auth_sessions", "--snapshot", snapshot, "--file", archive); err != nil {
		return "", err
	}
	assets, err := listBackupAssets(ctx, tx)
	if err != nil {
		return "", err
	}
	if err = tx.Commit(ctx); err != nil {
		return "", err
	}

	if err = copyBackupAssets(ctx, assets, s.assets, filepath.Join(dir, "assets")); err != nil {
		return "", err
	}
	// pg_dump fsyncs the archive by default; our own files are synced by writeBackupFile.
	databaseHash, err := backupDigest(archive)
	if err != nil {
		return "", err
	}
	hash, err := writeManifest(dir, backupManifest{
		Format: backupFormat, PostgresVersion: postgresVersion, ID: id, InstanceID: instance, Automatic: auto,
		CreatedAt: time.Now().UTC(), DatabaseHash: databaseHash, Assets: assets,
	})
	if err != nil {
		return "", err
	}
	if err = os.Rename(dir, filepath.Join(s.root, id)); err != nil {
		return "", err
	}
	return hash, syncDir(s.root)
}

func backupDBEmpty(ctx context.Context, conn *pgx.Conn) (bool, error) {
	var empty bool
	err := conn.QueryRow(ctx, `SELECT NOT EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
    )`).Scan(&empty)
	return empty, err
}

func (a *App) restoreBackup(ctx context.Context, conn *pgx.Conn, id string) error {
	s := a.backupStorage()
	pkg, err := s.verify(ctx, id, "")
	if err != nil {
		return err
	}
	empty, err := backupDBEmpty(ctx, conn)
	if err != nil {
		return err
	}
	if !empty {
		return errors.New("目标数据库非空，请使用全新的数据库卷")
	}
	if err = os.MkdirAll(s.assets, 0700); err != nil {
		return err
	}
	if err = backupDir(s.assets); err != nil {
		return err
	}
	files, err := os.ReadDir(s.assets)
	if err != nil {
		return err
	}
	if len(files) > 0 {
		return errors.New("目标附件目录非空，请使用全新的附件卷")
	}

	// Block startup before staging any files. A crash during a large copy
	// must not let the app initialize an apparently empty target database.
	// pg_restore commits independently, so clear the barrier only after
	// validation and identity rotation have committed together.
	if _, err = conn.Exec(ctx, "CREATE SCHEMA IF NOT EXISTS thinkflow_restore_in_progress"); err != nil {
		return err
	}
	dir, err := os.MkdirTemp(s.assets, ".restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err = copyBackupAssets(ctx, pkg.manifest.Assets, filepath.Join(pkg.dir, "assets"), dir); err != nil {
		return err
	}
	dirs, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	started, committed := false, false
	published := []string{}
	defer func() {
		// An interrupted client can lose the commit acknowledgement. Leave
		// the imported files alone unless SQL proves the database is empty.
		if committed {
			return
		}
		if started {
			if empty, err := backupDBEmpty(ctx, conn); err != nil || !empty {
				return
			}
		}
		for _, path := range published {
			os.RemoveAll(path)
		}
	}()
	for _, sub := range dirs {
		dest := filepath.Join(s.assets, sub.Name())
		if err = os.Rename(filepath.Join(dir, sub.Name()), dest); err != nil {
			return err
		}
		published = append(published, dest)
	}
	if err = syncDir(s.assets); err != nil {
		return err
	}
	started = true
	if err = a.pgTool(ctx, "pg_restore", "--single-transaction", "--exit-on-error", "--no-owner", "--no-acl", filepath.Join(pkg.dir, "database.dump")); err != nil {
		return err
	}
	committed = true
	restored, err := listBackupAssets(ctx, conn)
	if err != nil {
		return err
	}
	if !slices.Equal(restored, pkg.manifest.Assets) {
		return errors.New("恢复库的附件清单不一致，保留现场，请勿启动此目标实例")
	}
	return pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "TRUNCATE TABLE public.auth_sessions"); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE public.backup_settings
           SET instance_id=gen_random_uuid(), enabled=false, attempted_on=NULL
           WHERE instance_id=$1`, pkg.manifest.InstanceID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("恢复库的备份设置不完整")
		}
		// New index columns are required even when the old backup has
		// pending edits. Upgrade under the existing restore barrier before
		// recording those edits as immutable versions.
		if err = applyMigrations(ctx, tx); err != nil {
			return err
		}
		// A current backup already records this migration, but pg_dump
		// intentionally omits host-specific compression settings. Reapply
		// the idempotent policy against the target's available codecs.
		compression, err := migrations.SQL.ReadFile("016_history_compression.sql")
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, string(compression)); err != nil {
			return err
		}
		if err = a.recoverLive(ctx, tx); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "DROP SCHEMA thinkflow_restore_in_progress")
		return err
	})
}
