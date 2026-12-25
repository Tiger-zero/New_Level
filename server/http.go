package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5/pgconn"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"regexp"
	"strings"
)

type M = map[string]any
type handler func(http.ResponseWriter, *http.Request) error
type apiError struct {
	status  int
	message string
}

func (e *apiError) Error() string           { return e.message }
func fail(status int, message string) error { return &apiError{status, message} }
func respond(w http.ResponseWriter, status int, data any) error {
	b, err := json.Marshal(data)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(b)
	return nil
}
func writeError(w http.ResponseWriter, err error) {
	var problem *apiError
	var max *http.MaxBytesError
	var db *pgconn.PgError
	status, msg := 500, "服务暂时不可用，请重试"
	switch {
	case errors.As(err, &problem):
		status, msg = problem.status, problem.message
	case errors.As(err, &max):
		status, msg = 413, "文件或请求超过大小限制"
	case errors.As(err, &db):
		if db.Code == "22P02" || db.Code == "22021" || db.Code == "22P05" {
			status, msg = 400, "数据格式无效"
		} else {
			log.Printf("数据库错误 SQLSTATE %s", db.Code)
		}
	case errors.Is(err, context.Canceled):
		return
	default:
		log.Printf("请求失败 (%T)", err)
	}
	_ = respond(w, status, M{"message": msg})
}

func decode(r *http.Request, dst any) error {
	if r.ContentLength == 0 {
		return fail(400, "缺少请求内容")
	}
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media != "application/json" {
		return fail(415, "需要 JSON 请求")
	}
	dec := json.NewDecoder(r.Body)
	var extra json.RawMessage
	if err := dec.Decode(dst); err != nil {
		var max *http.MaxBytesError
		if errors.As(err, &max) {
			return err
		}
		return fail(400, "无效的请求内容")
	}
	if err := dec.Decode(&extra); err != io.EOF {
		return fail(400, "无效的请求内容")
	}
	return nil
}

var uuidRE = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func validUUID(s string) bool { return uuidRE.MatchString(s) }

func public(fn handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			writeError(w, err)
		}
	}
}
func (a *App) handle(fn handler) http.HandlerFunc {
	return public(func(w http.ResponseWriter, r *http.Request) error {
		user, err := a.authenticate(r)
		if err != nil {
			return err
		}
		if id := r.PathValue("id"); id != "" {
			if !validUUID(id) {
				return fail(400, "无效的 ID")
			}
			r.SetPathValue("id", strings.ToLower(id))
		}
		return fn(w, r.WithContext(context.WithValue(r.Context(), actorKey{}, user)))
	})
}
func (a *App) routes(web fs.FS) http.Handler {
	api := http.NewServeMux()
	api.HandleFunc("GET /api/health", public(func(w http.ResponseWriter, r *http.Request) error {
		if err := a.db.Ping(r.Context()); err != nil {
			return err
		}
		return respond(w, 200, M{"status": "ok"})
	}))
	a.registerAuth(api)
	a.registerPages(api)
	a.registerShares(api)
	a.registerLive(api)
	a.registerAssets(api)
	a.registerRetention(api)
	a.registerBackups(api)
	root := http.NewServeMux()
	root.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != "GET" && r.Method != "HEAD" {
			origin := r.Header.Get("Origin")
			if r.Header.Get("Sec-Fetch-Site") == "cross-site" || (origin != "" && origin != a.expectedOrigin(r)) {
				writeError(w, fail(403, "仅允许从当前站点提交"))
				return
			}
			if strings.HasPrefix(r.URL.Path, "/api/share/") {
				if !a.limits.allow(r, "guest-write", 60) {
					writeError(w, fail(429, "访客提交过于频繁，请稍后重试"))
					return
				}
				// Reject invalid and read-only links before reading a potentially
				// large body. Revalidate under a row lock before any change.
				if _, _, err := a.checkShare(r, true); err != nil {
					writeError(w, err)
					return
				}
			}
			limit := int64(16 << 20)
			switch r.URL.Path {
			case "/api/setup", "/api/login":
				limit = 8192
			case "/api/live/internal":
				limit = 40 << 20 // JSON document plus a base64-encoded Yjs snapshot
			case "/api/assets":
				limit = a.maxUpload + (1 << 20)
			}
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		}
		api.ServeHTTP(w, r)
	})
	if web != nil {
		files := http.FileServerFS(web)
		root.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" && r.Method != "HEAD" {
				writeError(w, fail(405, "请求方法不支持"))
				return
			}
			p := r.URL.Path
			if p == "/share" {
				w.Header().Set("X-Robots-Tag", "noindex, nofollow")
				w.Header().Set("Referrer-Policy", "no-referrer")
				w.Header().Set("X-Frame-Options", "DENY")
			}
			if p == "/" || p == "/index.html" || p == "/share" || strings.HasPrefix(p, "/p/") && validUUID(strings.TrimSuffix(p[3:], "/")) {
				w.Header().Set("Cache-Control", "no-cache")
				r.URL.Path = "/"
			} else if info, err := fs.Stat(web, strings.TrimPrefix(p, "/")); err != nil || !info.Mode().IsRegular() {
				writeError(w, fail(404, "未找到此资源"))
				return
			}
			files.ServeHTTP(w, r)
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		root.ServeHTTP(w, r)
	})
}
