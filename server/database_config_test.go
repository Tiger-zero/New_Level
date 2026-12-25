package server

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestDatabaseEnvironment(t *testing.T) {
	const password = "  @x:$%&/?#=+'雪\\end "
	t.Setenv("DATABASE_URL", "")
	t.Setenv("DB_NAME", "Notes-2026")
	t.Setenv("DB_USER", "writer_5")
	t.Setenv("DB_PASSWORD", password)

	dsn, err := databaseDSN()
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || cfg.Host != "postgres" || cfg.Port != 5432 || cfg.Database != "Notes-2026" ||
		cfg.User != "writer_5" || cfg.Password != password || cfg.TLSConfig != nil {
		t.Fatal("pgx did not receive the original database settings")
	}

	for key, invalid := range map[string][]string{
		"DB_NAME":     {"", "postgres", "Template1", "pg_temp", "../other", strings.Repeat("a", 64)},
		"DB_USER":     {"", "Postgres", "PUBLIC", "none", "pg_monitor", "user@external"},
		"DB_PASSWORD": {"", "  ", "bad\nline", "bad\rline"},
	} {
		t.Run(key, func(t *testing.T) {
			for _, value := range invalid {
				t.Setenv(key, value)
				dsn, err := databaseDSN()
				if err == nil || dsn != "" || !strings.Contains(err.Error(), key) || strings.Contains(err.Error(), password) {
					t.Fatalf("expected a safe configuration error for %s", key)
				}
			}
		})
	}

	t.Setenv("DATABASE_URL", "postgresql://localhost/dev")
	if dsn, err := databaseDSN(); err != nil || dsn != "postgresql://localhost/dev" {
		t.Fatal("standalone development URI was ignored")
	}
}
