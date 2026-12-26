package server

import (
	"context"
	"errors"
	"fmt"
	"github.com/Tiger-zero/New_Level/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

type App struct {
	thumbnails                               thumbnailCache
	db                                       *pgxpool.Pool
	databaseURL, assetDir, backupDir, origin string
	maxUpload                                int64
	writes                                   chan struct{}
	limits                                   rateLimits
	live                                     *collaboration
	passwords                                chan struct{}
}

type DBTX interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

// PostgreSQL's server_version_num for the pinned server and backup tools.
const postgresVersion = 180007

func requirePostgresVersion(version int) error {
	if version != postgresVersion {
		return fmt.Errorf("Thinkflow 仅支持 PostgreSQL %d.%d，当前数据库版本号为 %d。请使用配套镜像和全新数据目录。", postgresVersion/10000, postgresVersion%10000, version)
	}
	return nil
}

func newApp(ctx context.Context, dsn string) (*App, error) {
	live, err := newCollaboration(os.Getenv("COLLAB_URL"), os.Getenv("COLLAB_SECRET"))
	if err != nil {
		return nil, err
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("数据库连接配置无效")
	}
	cfg.MaxConns = 10
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	// Check before any migrations, scheduled jobs or CLI backup/restore writes.
	var version int
	if err = pool.QueryRow(ctx, "SELECT current_setting('server_version_num')::int").Scan(&version); err == nil {
		err = requirePostgresVersion(version)
	}
	if err != nil {
		pool.Close()
		return nil, err
	}
	return &App{db: pool, live: live, databaseURL: dsn, writes: make(chan struct{}, cfg.MaxConns-2), passwords: make(chan struct{}, 2), maxUpload: 50 << 20}, nil
}

func (a *App) write(ctx context.Context, fn func(pgx.Tx) error) error {
	return a.transact(ctx, "SELECT pg_advisory_xact_lock_shared(792614)", fn)
}
func (a *App) maintenance(ctx context.Context, fn func(pgx.Tx) error) error {
	return a.transact(ctx, "SELECT pg_advisory_xact_lock(792614)", fn)
}
func (a *App) transact(ctx context.Context, lock string, fn func(pgx.Tx) error) error {
	// Queue before checkout. Even during a backup two connections remain for readers.
	select {
	case a.writes <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-a.writes }()
	return pgx.BeginFunc(ctx, a.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, lock); err != nil {
			return err
		}
		return fn(tx)
	})
}
func (a *App) migrate(ctx context.Context) error {
	return a.maintenance(ctx, func(tx pgx.Tx) error {
		var restoring bool
		if err := tx.QueryRow(ctx, "SELECT to_regnamespace('thinkflow_restore_in_progress') IS NOT NULL").Scan(&restoring); err != nil {
			return err
		}
		if restoring {
			return errors.New("整站恢复未完成，已阻止启动。请检查恢复日志并使用全新数据卷重新恢复。")
		}
		return applyMigrations(ctx, tx)
	})
}

// The caller holds the exclusive maintenance lock. During restore this must
// use the same session and transaction as the final live-document checkpoint.
func applyMigrations(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"); err != nil {
		return err
	}
	var incompatible bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT FROM schema_migrations) AND NOT EXISTS (SELECT FROM schema_migrations WHERE name='001_thinkflow.sql')").Scan(&incompatible); err != nil {
		return err
	}
	if incompatible {
		return errors.New("检测到旧版数据库，Thinkflow 需要独立的新项目和空目录。原库未修改。")
	}
	names, err := fs.Glob(migrations.SQL, "*.sql")
	if err != nil {
		return err
	}
	for _, name := range names {
		var done bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM schema_migrations WHERE name=$1)", name).Scan(&done); err != nil {
			return err
		}
		if done {
			continue
		}
		sql, err := migrations.SQL.ReadFile(name)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, string(sql)); err != nil {
			return fmt.Errorf("迁移 %s 失败: %w", name, err)
		}
		if _, err = tx.Exec(ctx, "INSERT INTO schema_migrations(name) VALUES ($1)", name); err != nil {
			return err
		}
	}
	return nil
}

func env(name, def string) string {
	if s := os.Getenv(name); s != "" {
		return s
	}
	return def
}

// Keep the Compose name rules in sync with the PostgreSQL entrypoint.
var databaseIdentifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,62}$`)

func validDatabaseIdentifier(value string) bool {
	lower := strings.ToLower(value)
	return databaseIdentifier.MatchString(value) && !strings.HasPrefix(lower, "pg_") &&
		lower != "postgres" && lower != "template0" && lower != "template1"
}

func databaseDSN() (string, error) {
	// Standalone development can supply a full URI. Compose supplies separate fields.
	if raw := os.Getenv("DATABASE_URL"); raw != "" {
		return raw, nil
	}
	name, user, password := os.Getenv("DB_NAME"), os.Getenv("DB_USER"), os.Getenv("DB_PASSWORD")
	if !validDatabaseIdentifier(name) {
		return "", errors.New("请设置有效的 DB_NAME")
	}
	if !validDatabaseIdentifier(user) || strings.EqualFold(user, "public") || strings.EqualFold(user, "none") {
		return "", errors.New("请将 DB_USER 设为普通业务账号")
	}
	if strings.TrimSpace(password) == "" || strings.ContainsAny(password, "\r\n") {
		return "", errors.New("请设置非空的单行 DB_PASSWORD")
	}
	// Quote the original password once for pgx and the backup tools.
	u := url.URL{
		Scheme: "postgresql", Host: "postgres:5432", Path: "/" + name,
		User: url.UserPassword(user, password), RawQuery: "sslmode=disable",
	}
	return u.String(), nil
}

func (a *App) serve(ctx context.Context, web fs.FS) error {
	if raw := os.Getenv("APP_ORIGIN"); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") {
			return errors.New("APP_ORIGIN 无效")
		}
		a.origin = u.Scheme + "://" + u.Host
	}
	if err := a.maintenance(ctx, func(tx pgx.Tx) error { return a.recoverLive(ctx, tx) }); err != nil {
		return err
	}
	if err := a.initializeSetup(ctx); err != nil {
		return err
	}
	tcp, err := net.Listen("tcp", net.JoinHostPort(env("BIND_HOST", "0.0.0.0"), env("PORT", "8923")))
	if err != nil {
		return err
	}
	app := &http.Server{Handler: a.routes(web), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second, ReadTimeout: 5 * time.Minute}
	workers, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Go(func() { a.runRetention(workers) })
	wg.Go(func() { a.runBackups(workers) })
	done := make(chan error, 1)
	go func() { done <- app.Serve(tcp) }()
	log.Printf("Thinkflow Go 服务已启动 %s", tcp.Addr())
	select {
	case err = <-done:
	case <-ctx.Done():
		shutdown, stop := context.WithTimeout(context.Background(), 8*time.Second)
		defer stop()
		err = app.Shutdown(shutdown)
		if err != nil {
			_ = app.Close()
		}
	}
	cancel()
	wg.Wait()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
