package server

import (
	"context"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func testEmptyApp(t *testing.T) *App {
	t.Helper()
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("set TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx := t.Context()
	u, err := url.Parse(base)
	if err != nil {
		t.Fatal("invalid test database URL")
	}
	admin, err := pgx.Connect(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { admin.Close(context.Background()) })
	name := "test_thinkflow_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+name+" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C.utf8' LC_CTYPE 'C.utf8'"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	u.Path = "/" + name
	a, err := newApp(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.db.Close)
	a.assetDir = t.TempDir()
	a.backupDir = t.TempDir()
	return a
}
func testApp(t *testing.T) *App {
	t.Helper()
	a := testEmptyApp(t)
	if err := a.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	return a
}
