package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

const backupFormat = 4

var (
	backupIDPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$`)
	backupHashPattern  = regexp.MustCompile(`^[0-9a-f]{64}$`)
	errInvalidPackage  = errors.New("备份清单、数据库或附件校验失败")
	errMissingPackage  = errors.New("备份不存在")
	errInvalidBackupID = errors.New("请提供完整备份目录名")
)

type backupStore struct {
	root   string
	assets string
}

type backupAsset struct {
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type backupManifest struct {
	Format          int           `json:"format"`
	PostgresVersion int           `json:"postgresVersionNum"`
	ID              string        `json:"id"`
	CreatedAt       time.Time     `json:"createdAt"`
	InstanceID      string        `json:"instanceId"`
	Automatic       bool          `json:"automatic"`
	DatabaseHash    string        `json:"databaseSha256"`
	Assets          []backupAsset `json:"assets"`
}

type backupReceipt struct {
	ID     string `json:"id"`
	Bytes  int64  `json:"bytes"`
	Assets int    `json:"assets"`
}

type backupItem struct {
	backupReceipt
	CreatedAt time.Time `json:"createdAt"`
	Automatic bool      `json:"automatic"`
}

type backupPackage struct {
	dir      string
	manifest backupManifest
	hash     string
	item     backupItem
}

func (a backupAsset) path() string {
	// SHA256 is checked when loading either a manifest or the database list.
	return assetPath("", a.SHA256)
}

func backupDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errInvalidPackage
	}
	return nil
}

func backupFile(path string) (fs.FileInfo, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errInvalidPackage
	}
	return info, nil
}

func backupDigest(path string) (string, error) {
	if _, err := backupFile(path); err != nil {
		return "", err
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func writeManifest(dir string, m backupManifest) (string, error) {
	data, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	for name, b := range map[string][]byte{"manifest.json": data, "manifest.sha256": []byte(hash + "\n")} {
		path := filepath.Join(dir, name)
		if err = writeBackupFile(path, bytes.NewReader(b)); err != nil {
			return "", err
		}
	}
	return hash, syncDir(dir)
}

func writeBackupFile(path string, src io.Reader) error {
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, src)
	if err == nil {
		err = out.Sync()
	}
	return errors.Join(err, out.Close())
}

func (a backupAsset) verify(root string) error {
	path := filepath.Join(root, a.path())
	if err := backupDir(filepath.Dir(path)); err != nil {
		return err
	}
	info, err := backupFile(path)
	if err != nil || info.Size() != a.Size {
		return errInvalidPackage
	}
	hash, err := backupDigest(path)
	if err != nil || hash != a.SHA256 {
		return errInvalidPackage
	}
	return nil
}

// Copy to a private staging area. Re-read the copy before publishing it, so
// missing or modified live blobs never result in a successful backup.
func (a backupAsset) copyTo(source, target string) error {
	from, to := filepath.Join(source, a.path()), filepath.Join(target, a.path())
	if err := backupDir(filepath.Dir(from)); err != nil {
		return err
	}
	info, err := backupFile(from)
	if err != nil || info.Size() != a.Size {
		return errInvalidPackage
	}
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	if err = os.MkdirAll(filepath.Dir(to), 0700); err != nil {
		return err
	}
	if err = writeBackupFile(to, in); err != nil {
		return err
	}
	if err = a.verify(target); err != nil {
		return err
	}
	return syncDir(filepath.Dir(to))
}

func copyBackupAssets(ctx context.Context, assets []backupAsset, from, to string) error {
	if len(assets) == 0 {
		return nil
	}
	if err := backupDir(from); err != nil {
		return err
	}
	for _, a := range assets {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := a.copyTo(from, to); err != nil {
			return err
		}
	}
	return syncDir(to)
}

func (s backupStore) inspect(id string) (*backupPackage, error) {
	if !backupIDPattern.MatchString(id) {
		return nil, errInvalidBackupID
	}
	dir := filepath.Join(s.root, id)
	for _, path := range []string{s.root, dir} {
		if err := backupDir(path); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil, errMissingPackage
			}
			return nil, errInvalidPackage
		}
	}
	file, checksum := filepath.Join(dir, "manifest.json"), filepath.Join(dir, "manifest.sha256")
	if _, err := backupFile(file); err != nil {
		return nil, errInvalidPackage
	}
	if info, err := backupFile(checksum); err != nil || info.Size() > 128 {
		return nil, errInvalidPackage
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, errInvalidPackage
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	expected, err := os.ReadFile(checksum)
	if err != nil || strings.TrimSpace(string(expected)) != hash {
		return nil, errInvalidPackage
	}
	var m backupManifest
	if err = json.Unmarshal(data, &m); err != nil || m.Format != backupFormat || m.PostgresVersion != postgresVersion ||
		m.ID != id || m.CreatedAt.IsZero() ||
		!validUUID(m.InstanceID) || m.Assets == nil || !backupHashPattern.MatchString(m.DatabaseHash) {
		return nil, errInvalidPackage
	}
	archive, err := backupFile(filepath.Join(dir, "database.dump"))
	if err != nil || archive.Size() == 0 {
		return nil, errInvalidPackage
	}
	size := archive.Size()
	// The source query returns distinct hashes in ascending order.
	for i, a := range m.Assets {
		if !backupHashPattern.MatchString(a.SHA256) || a.Size < 0 || a.Size > math.MaxInt64-size ||
			(i > 0 && m.Assets[i-1].SHA256 >= a.SHA256) {
			return nil, errInvalidPackage
		}
		size += a.Size
	}
	item := backupItem{backupReceipt{id, size, len(m.Assets)}, m.CreatedAt, m.Automatic}
	return &backupPackage{dir, m, hash, item}, nil
}

func (s backupStore) list(ctx context.Context) ([]backupItem, error) {
	items := []backupItem{}
	if err := backupDir(s.root); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return items, nil
		}
		return nil, err
	}
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !entry.IsDir() || !backupIDPattern.MatchString(entry.Name()) {
			continue
		}
		if pkg, err := s.inspect(entry.Name()); err == nil {
			items = append(items, pkg.item)
		}
	}
	slices.SortFunc(items, func(a, b backupItem) int { return b.CreatedAt.Compare(a.CreatedAt) })
	return items, nil
}

func (s backupStore) verify(ctx context.Context, id, expected string) (*backupPackage, error) {
	pkg, err := s.inspect(id)
	if err != nil {
		return nil, err
	}
	if expected != "" && expected != pkg.hash {
		return nil, errInvalidPackage
	}
	hash, err := backupDigest(filepath.Join(pkg.dir, "database.dump"))
	if err != nil || hash != pkg.manifest.DatabaseHash {
		return nil, errInvalidPackage
	}
	root := filepath.Join(pkg.dir, "assets")
	if len(pkg.manifest.Assets) > 0 && backupDir(root) != nil {
		return nil, errInvalidPackage
	}
	for _, a := range pkg.manifest.Assets {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if a.verify(root) != nil {
			return nil, errInvalidPackage
		}
	}
	return pkg, nil
}

// A successful journal entry from this installation and a full readback
// are both required before deleting anything. Preserve unrecognized files.
func (s backupStore) expire(ctx context.Context, id, instance, expected string) error {
	if expected == "" {
		return errInvalidPackage
	}
	pkg, err := s.verify(ctx, id, expected)
	if err != nil {
		return err
	}
	if !pkg.manifest.Automatic || pkg.manifest.InstanceID != instance {
		return errInvalidPackage
	}
	allowed := map[string]bool{".": true, "database.dump": true, "manifest.json": true, "manifest.sha256": true}
	for _, a := range pkg.manifest.Assets {
		file := filepath.Join("assets", a.path())
		allowed["assets"], allowed[filepath.Dir(file)], allowed[file] = true, true, true
	}
	err = filepath.WalkDir(pkg.dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(pkg.dir, path)
		if err != nil || !allowed[name] || d.Type()&os.ModeSymlink != 0 {
			return errInvalidPackage
		}
		delete(allowed, name)
		return nil
	})
	if err != nil {
		return err
	}
	if len(allowed) > 0 {
		return errInvalidPackage
	}
	retired := filepath.Join(s.root, ".expired-"+uuid.NewString())
	if err = os.Rename(pkg.dir, retired); err != nil {
		return err
	}
	if err = os.RemoveAll(retired); err != nil {
		return err
	}
	return syncDir(s.root)
}
