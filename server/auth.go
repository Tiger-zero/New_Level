package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/argon2"
)

const (
	sessionName  = "new_level_session"
	pendingSetup = " FROM pending_setup WHERE NOT EXISTS (SELECT 1 FROM users)"
	// Fixed parameters are part of the storage format, not selected from user input.
	passwordPrefix = "$argon2id$v=19$m=65536,t=3,p=1$"
)

type actorKey struct{}
type account struct {
	ID       string `json:"id"`
	Username string `json:"username"`
}

func ownerID(r *http.Request) string { return r.Context().Value(actorKey{}).(account).ID }

type credentials struct{ Username, Password, Token string }
type window struct {
	until time.Time
	used  int
}
type rateLimits struct {
	mu    sync.Mutex
	ips   map[string]window
	sweep time.Time
}

func (l *rateLimits) allow(r *http.Request, action string, limit int) bool {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.ips == nil {
		l.ips = make(map[string]window)
	}
	if now.After(l.sweep) {
		for k, v := range l.ips {
			if now.After(v.until) {
				delete(l.ips, k)
			}
		}
		l.sweep = now.Add(time.Minute)
	}
	key := action + ":" + ip
	cur, ok := l.ips[key]
	if !ok && len(l.ips) >= 10000 {
		return false
	}
	if now.After(cur.until) {
		cur = window{until: now.Add(time.Minute)}
	}
	if cur.used >= limit {
		return false
	}
	cur.used++
	l.ips[key] = cur
	return true
}
func (a *App) expectedOrigin(r *http.Request) string {
	if a.origin != "" {
		return a.origin
	}
	if r.TLS != nil {
		return "https://" + r.Host
	}
	return "http://" + r.Host
}
func (a *App) registerAuth(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/setup", public(func(w http.ResponseWriter, r *http.Request) error {
		var required bool
		if err := a.db.QueryRow(r.Context(), "SELECT EXISTS(SELECT 1"+pendingSetup+")").Scan(&required); err != nil {
			return err
		}
		return respond(w, 200, M{"required": required})
	}))
	mux.HandleFunc("POST /api/setup", public(func(w http.ResponseWriter, r *http.Request) error {
		if !a.limits.allow(r, "setup", 10) {
			return fail(429, "请求频繁，请稍后重试")
		}
		var c credentials
		if err := decode(r, &c); err != nil {
			return err
		}
		if err := a.createAdmin(r.Context(), c, false); err != nil {
			return err
		}
		return respond(w, 201, M{"username": c.Username})
	}))
	mux.HandleFunc("POST /api/login", public(a.login))
	mux.HandleFunc("GET /api/me", a.handle(func(w http.ResponseWriter, r *http.Request) error {
		return respond(w, 200, r.Context().Value(actorKey{}))
	}))
	mux.HandleFunc("POST /api/logout", a.handle(func(w http.ResponseWriter, r *http.Request) error {
		cookie, _ := r.Cookie(sessionName)
		err := a.write(r.Context(), func(tx pgx.Tx) error {
			_, err := tx.Exec(r.Context(), "DELETE FROM auth_sessions WHERE token_hash=$1", sessionDigest(cookie.Value))
			return err
		})
		if err != nil {
			return err
		}
		a.setSession(w, r, "", -1)
		w.WriteHeader(http.StatusNoContent)
		return nil
	}))
}

func (a *App) initializeSetup(ctx context.Context) error {
	var issued string
	err := a.write(ctx, func(tx pgx.Tx) error {
		var pending bool
		err := tx.QueryRow(ctx, "SELECT singleton"+pendingSetup+" FOR UPDATE").Scan(&pending)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		token := os.Getenv("ADMIN_SETUP_TOKEN")
		if token == "" {
			issued = base64.RawURLEncoding.EncodeToString(randomBytes(24))
			token = issued
		}
		if len(token) < 24 || len(token) > 256 || strings.IndexFunc(token, unicode.IsSpace) != -1 {
			return errors.New("ADMIN_SETUP_TOKEN 须为 24–256 位无空白的随机字符串")
		}
		sum := sha256.Sum256([]byte(token))
		_, err = tx.Exec(ctx, "UPDATE pending_setup SET token_hash=$1", sum[:])
		return err
	})
	if err == nil && issued != "" {
		fmt.Println("Thinkflow 首次初始化码：" + issued)
	}
	return err
}
func (a *App) createAdmin(ctx context.Context, c credentials, cli bool) error {
	return a.write(ctx, func(tx pgx.Tx) error {
		var hash []byte
		err := tx.QueryRow(ctx, "SELECT token_hash"+pendingSetup+" FOR UPDATE").Scan(&hash)
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(409, "工作区已初始化")
		}
		if err != nil {
			return err
		}
		got := sha256.Sum256([]byte(c.Token))
		if !cli && subtle.ConstantTimeCompare(got[:], hash) != 1 {
			return fail(403, "初始化码无效，请核对当前初始化码")
		}
		if c.Username == "" || utf8.RuneCountInString(c.Username) > 100 || strings.TrimSpace(c.Username) != c.Username || strings.IndexFunc(c.Username, unicode.IsControl) != -1 {
			return fail(400, "用户名须为 1–100 个字符，首尾不能有空格")
		}
		if n := utf8.RuneCountInString(c.Password); n < 12 || n > 1024 {
			return fail(400, "密码长度须为 12–1024 个字符")
		}
		salt := randomBytes(16)
		encoded := passwordPrefix + base64.RawStdEncoding.EncodeToString(salt) + "$" + base64.RawStdEncoding.EncodeToString(passwordKey(c.Password, salt))
		if _, err = tx.Exec(ctx, "INSERT INTO users(username,password_hash) VALUES($1,$2)", c.Username, encoded); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "DELETE FROM pending_setup")
		return err
	})
}
func passwordKey(s string, salt []byte) []byte {
	return argon2.IDKey([]byte(s), salt, 3, 64*1024, 1, 32)
}
func randomBytes(n int) []byte { b := make([]byte, n); rand.Read(b); return b }
func matchPassword(encoded, password string) bool {
	rest, ok := strings.CutPrefix(encoded, passwordPrefix)
	saltText, digestText, found := strings.Cut(rest, "$")
	salt, err1 := base64.RawStdEncoding.DecodeString(saltText)
	want, err2 := base64.RawStdEncoding.DecodeString(digestText)
	if !ok || !found || err1 != nil || err2 != nil || len(salt) != 16 || len(want) != 32 {
		passwordKey(password, make([]byte, 16))
		return false
	}
	return subtle.ConstantTimeCompare(passwordKey(password, salt), want) == 1
}
func sessionDigest(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
func (a *App) setSession(w http.ResponseWriter, r *http.Request, token string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: sessionName, Value: token, Path: "/", HttpOnly: true, Secure: strings.HasPrefix(a.expectedOrigin(r), "https://"), SameSite: http.SameSiteStrictMode, MaxAge: maxAge})
}
func (a *App) login(w http.ResponseWriter, r *http.Request) error {
	if !a.limits.allow(r, "login", 20) {
		return fail(429, "登录尝试过多，请稍后重试")
	}
	var c credentials
	if err := decode(r, &c); err != nil {
		return err
	}
	if c.Username == "" || utf8.RuneCountInString(c.Username) > 100 || c.Password == "" || utf8.RuneCountInString(c.Password) > 1024 {
		return fail(400, "账号或密码长度无效")
	}
	ctx := r.Context()
	var user account
	var hash string
	err := a.db.QueryRow(ctx, "SELECT id,username,password_hash FROM users WHERE username=$1", c.Username).Scan(&user.ID, &user.Username, &hash)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	// Bound the total RAM spent on simultaneous Argon2 computations on small hosts.
	select {
	case a.passwords <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	matches := matchPassword(hash, c.Password)
	<-a.passwords
	if !matches {
		return fail(401, "账号或密码错误")
	}
	token := hex.EncodeToString(randomBytes(32))
	err = a.write(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "DELETE FROM auth_sessions WHERE expires_at<=now()"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '30 days')", sessionDigest(token), user.ID)
		return err
	})
	if err != nil {
		return err
	}
	a.setSession(w, r, token, 30*24*3600)
	return respond(w, 200, user)
}
func (a *App) authenticate(r *http.Request) (account, error) {
	cookie, err := r.Cookie(sessionName)
	var u account
	if err != nil || len(cookie.Value) != 64 {
		return u, fail(401, "请登录工作区")
	}
	err = a.db.QueryRow(r.Context(), `SELECT u.id,u.username FROM auth_sessions s JOIN users u ON s.user_id=u.id
 WHERE s.token_hash=$1 AND s.expires_at>now()`, sessionDigest(cookie.Value)).Scan(&u.ID, &u.Username)
	if errors.Is(err, pgx.ErrNoRows) {
		return u, fail(401, "请登录工作区")
	}
	return u, err
}
