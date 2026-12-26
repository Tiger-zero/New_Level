package server

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

const maxTreePackage = 128 << 20

type treeRequest struct {
	Index string `json:"index"`
	Pages []struct {
		ID   string `json:"id"`
		HTML string `json:"html"`
	} `json:"pages"`
	Assets []string `json:"assets"`
}

type treeFile struct {
	name, html, hash string
	size             int64
}

// Limit concurrent manifests and disk reads independently of normal writes.
// Authenticate before reserving a slot and reject overload before decoding.
func (a *App) exportTreeHandler() handler {
	slots := make(chan struct{}, 2)
	return func(w http.ResponseWriter, r *http.Request) error {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
			return a.exportTree(w, r)
		default:
			return fail(429, "正在导出的资料包过多，请稍后重试。")
		}
	}
}

// Only server-selected names enter the archive. The same HTML renderer is
// used for local exports; neither the HTML nor asset paths become web routes.
func (a *App) exportTree(w http.ResponseWriter, r *http.Request) error {
	var body treeRequest
	if err := decode(r, &body); err != nil {
		return err
	}
	if body.Index == "" || len(body.Pages) == 0 || len(body.Pages) > 100 || len(body.Assets) > 500 {
		return fail(400, "资料包需要目录和 1 到 100 个页面，最多包含 500 个附件。")
	}
	ids := make([]string, len(body.Pages))
	for i, p := range body.Pages {
		if !validUUID(p.ID) || p.HTML == "" {
			return fail(400, "无效的资料包页面")
		}
		ids[i] = p.ID
	}
	for _, id := range body.Assets {
		if !validUUID(id) {
			return fail(400, "无效的资料包附件")
		}
	}

	// Finish all owner checks before sending any bytes and release database
	// connections before the potentially slow download. Counts reject repeats.
	ctx, owner := r.Context(), ownerID(r)
	var count int
	err := a.db.QueryRow(ctx, `SELECT count(*) FROM pages WHERE owner_id=$1 AND deleted_at IS NULL
		AND id=ANY($2::text[]::uuid[])`, owner, ids).Scan(&count)
	if err != nil {
		return err
	}
	if count != len(ids) {
		return fail(404, "资料包页面已失效，请重新选择。")
	}
	files := []treeFile{{name: "index.html", html: body.Index, size: int64(len(body.Index))}}
	var paths []string
	if len(body.Assets) > 0 {
		rows, err := a.db.Query(ctx, `SELECT id,mime,sha256,size FROM assets
			WHERE owner_id=$1 AND id=ANY($2::text[]::uuid[])`, owner, body.Assets)
		if err != nil {
			return err
		}
		type asset struct {
			ID, Mime, Hash string
			Size           int64
		}
		assets, err := pgx.CollectRows(rows, pgx.RowToStructByPos[asset])
		if err != nil {
			return err
		}
		if len(assets) != len(body.Assets) {
			return fail(404, "资料包附件不存在或不可用。")
		}
		ext := map[string]string{"image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp",
			"image/gif": "gif", "image/avif": "avif", "application/pdf": "pdf"}
		for _, asset := range assets {
			suffix := ext[asset.Mime]
			if suffix == "" {
				suffix = "bin"
			}
			base := "assets/" + asset.ID
			name := base + "." + suffix
			// The renderer escapes literal quotation marks in user text.
			paths = append(paths, `"../`+base+`"`, `"../`+name+`"`)
			if !backupHashPattern.MatchString(asset.Hash) || asset.Size < 0 || asset.Size > maxTreePackage {
				return fail(400, "无效的资料包附件")
			}
			files = append(files, treeFile{name: name, hash: asset.Hash, size: asset.Size})
		}
	}
	links := strings.NewReplacer(paths...)
	for _, p := range body.Pages {
		html := links.Replace(p.HTML)
		files = append(files, treeFile{name: "pages/" + p.ID + ".html", html: html, size: int64(len(html))})
	}

	// Stored entries, ASCII paths, no extra fields, well below ZIP64 limits.
	// Include both headers, data descriptors and the end-of-directory record.
	size := int64(22)
	for _, file := range files {
		size += file.size + int64(30+46+16+2*len(file.name))
	}
	if size > maxTreePackage {
		return fail(413, "资料包超过 128 MiB，请减少所选页面。")
	}
	if len(body.Assets) > 0 {
		dir, err := os.OpenRoot(a.assetDir)
		if err != nil {
			return err
		}
		defer dir.Close()
		for _, file := range files {
			if file.hash == "" {
				continue
			}
			info, err := dir.Lstat(assetPath("", file.hash))
			if err != nil || !info.Mode().IsRegular() || info.Size() != file.size {
				return fail(500, "附件不可用，请检查资料包中的附件。")
			}
		}
		return streamTree(w, r, dir, files, size)
	}
	return streamTree(w, r, nil, files, size)
}

func streamTree(w http.ResponseWriter, r *http.Request, dir *os.Root, files []treeFile, size int64) error {
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", "attachment; filename=thinkflow.zip")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("X-Archive-Size", strconv.FormatInt(size, 10))
	// Send the expected size before reading attachments so a checksum
	// failure is distinguishable from an unavailable endpoint.
	if flush, ok := w.(http.Flusher); ok {
		flush.Flush()
	}
	archive := zip.NewWriter(w)
	// Never append a JSON error to a partial download or finish a damaged ZIP.
	for _, file := range files {
		out, err := archive.CreateHeader(&zip.FileHeader{Name: file.name, Method: zip.Store})
		if err != nil || r.Context().Err() != nil || !file.write(out, dir) {
			panic(http.ErrAbortHandler)
		}
	}
	if archive.Close() != nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}

func (file treeFile) write(out io.Writer, dir *os.Root) bool {
	if file.hash == "" {
		_, err := io.WriteString(out, file.html)
		return err == nil
	}
	f, err := dir.Open(assetPath("", file.hash))
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(f, file.size+1))
	return err == nil && n == file.size && hex.EncodeToString(h.Sum(nil)) == file.hash
}
