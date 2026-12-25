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

func TestPostgresVersion(t *testing.T) {
	if err := requirePostgresVersion(180007); err != nil {
		t.Fatal(err)
	}
	for _, version := range []int{0, 170006, 180006, 180008, 190000} {
		if err := requirePostgresVersion(version); err == nil || !strings.Contains(err.Error(), "18.7") {
			t.Errorf("version %d should be rejected with the required version: %v", version, err)
		}
	}
}

func testEmptyApp(t *testing.T) *App {
	t.Helper()
	// Keep HTTP-only fixtures isolated from a running developer workspace.
	// Live tests attach their own test server with a dedicated secret.
	t.Setenv("COLLAB_URL", "")
	t.Setenv("COLLAB_SECRET", "")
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
