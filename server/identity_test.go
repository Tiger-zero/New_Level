package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAppIdentity(t *testing.T) {
	for _, key := range []string{"PUID", "PGID"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, "")
			if err := os.Unsetenv(key); err != nil {
				t.Fatal(err)
			}
			if id, err := appID(key, 1000); err != nil || id != 1000 {
				t.Fatalf("missing %s: %d, %v", key, id, err)
			}
			for _, invalid := range []string{"", " ", "0", "00", "-1", "1:2", "admin", "1.5", "2147483648", "4294967295"} {
				t.Setenv(key, invalid)
				if _, err := appID(key, 1000); err == nil || !strings.Contains(err.Error(), key) {
					t.Errorf("expected a %s error for %q, got %v", key, invalid, err)
				}
			}
			t.Setenv(key, "1026")
			if id, err := appID(key, 1000); err != nil || id != 1026 {
				t.Fatalf("custom %s: %d, %v", key, id, err)
			}
		})
	}
}

func TestMountSafety(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	link := filepath.Join(root, "link")
	if err := os.Mkdir(target, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "keep")
	if err := os.WriteFile(file, []byte("untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{link, file, filepath.Join(root, "missing")} {
		if err := prepareMount(bad, 1026, 100); err == nil {
			t.Errorf("accepted invalid mount %s", bad)
		}
	}
	if err := os.Chmod(root, 0750); err != nil {
		t.Fatal(err)
	}
	if err := prepareMount(root, 1026, 100); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(root); err != nil || info.Mode().Perm() != 0750 {
		t.Fatal("modified a nonempty directory", err)
	}
	if b, err := os.ReadFile(file); err != nil || string(b) != "untouched" {
		t.Fatal("changed existing file", err)
	}
}
