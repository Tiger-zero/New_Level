package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// The sidecar is an internal deployment service. Never send its bearer
// secret or WebSocket handshakes to an inherited HTTP(S)_PROXY.
var liveTransport = func() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = 10 * time.Second
	return transport
}()

// Only the Go service sees login cookies and share links. A reconnect needs
// a fresh, single-use ticket. Permits never leave the two server processes.
// A process restart drops both kinds of handle, but not a single accepted edit.
type collaboration struct {
	target  *url.URL
	secret  string
	mu      sync.Mutex
	grants  map[string]liveGrant
	indexes []roomIndex
	sweep   time.Time
}

type liveGrant struct {
	page, room, digest string
	guest, permit      bool
	expires            time.Time
}

func newCollaboration(address, secret string) (*collaboration, error) {
	if address == "" && secret == "" {
		return nil, nil
	}
	target, err := url.Parse(address)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Hostname() == "" || target.User != nil || target.RawQuery != "" || target.Fragment != "" || (target.Path != "" && target.Path != "/") {
		return nil, errors.New("COLLAB_URL 必须为协作服务的 HTTP 或 HTTPS 地址")
	}
	if len(secret) < 32 || strings.TrimSpace(secret) != secret || strings.ContainsAny(secret, "\r\n") {
		return nil, errors.New("COLLAB_SECRET 须为至少 32 字节的单行随机密钥")
	}
	return &collaboration{target: target, secret: secret, grants: make(map[string]liveGrant)}, nil
}

func (c *collaboration) issue(g liveGrant, permit bool) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if now.After(c.sweep) {
		for token, grant := range c.grants {
			if !grant.expires.After(now) {
				delete(c.grants, token)
			}
		}
		c.sweep = now.Add(time.Minute)
	}
	if len(c.grants) >= 10000 {
		return "", fail(429, "协作连接过多，请稍后重试")
	}
	g.permit = permit
	g.expires = now.Add(time.Minute)
	token := base64.RawURLEncoding.EncodeToString(randomBytes(32))
	c.grants[token] = g
	return token, nil
}

func (c *collaboration) access(token, room string, join bool) (liveGrant, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	g, ok := c.grants[token]
	now := time.Now()
	if !ok || g.permit == join || g.room != room || !g.expires.After(now) {
		return liveGrant{}, fail(403, "协作凭证无效或已过期")
	}
	if join {
		delete(c.grants, token)
	} else {
		// The server checks each connected client periodically.
		g.expires = now.Add(time.Minute)
		c.grants[token] = g
	}
	return g, nil
}

func (a *App) registerLive(mux *http.ServeMux) {
	if a.live == nil {
		return
	}
	mux.HandleFunc("POST /api/pages/{id}/live", a.handle(a.liveTicket))
	mux.HandleFunc("POST /api/share/live", public(a.liveTicket))
	mux.HandleFunc("POST /api/live/internal", public(a.liveInternal))
	mux.HandleFunc("GET /api/live/socket", public(a.liveSocket))
}

func (a *App) liveSocket(w http.ResponseWriter, r *http.Request) error {
	if len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != a.expectedOrigin(r) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		return fail(403, "仅允许从当前站点连接")
	}
	upgrade := false
	for _, line := range r.Header.Values("Connection") {
		for token := range strings.SplitSeq(line, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "Upgrade") {
				upgrade = true
			}
		}
	}
	key, err := base64.StdEncoding.DecodeString(r.Header.Get("Sec-WebSocket-Key"))
	if r.Method != "GET" || !upgrade || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || r.ContentLength != 0 ||
		r.Header.Get("Sec-WebSocket-Version") != "13" || err != nil || len(key) != 16 {
		return fail(400, "需要 WebSocket 连接")
	}
	if !a.limits.allow(r, "socket", 120) {
		return fail(429, "协作连接过于频繁")
	}
	proxy := httputil.ReverseProxy{Transport: liveTransport, Rewrite: func(p *httputil.ProxyRequest) {
		// Never forward user credentials, arbitrary paths or query parameters
		// to the collaboration container's control endpoints.
		p.Out.URL = &url.URL{Scheme: a.live.target.Scheme, Host: a.live.target.Host, Path: "/"}
		p.Out.Host = a.live.target.Host
		p.Out.Header = make(http.Header)
		p.Out.Header.Set("Connection", "Upgrade")
		p.Out.Header.Set("Upgrade", "websocket")
		for _, k := range []string{"Sec-WebSocket-Key", "Sec-WebSocket-Version", "Sec-WebSocket-Protocol", "Sec-WebSocket-Extensions"} {
			if v := p.In.Header.Get(k); v != "" {
				p.Out.Header.Set(k, v)
			}
		}
	}}
	proxy.ServeHTTP(w, r)
	return nil
}

func (a *App) liveTicket(w http.ResponseWriter, r *http.Request) error {
	g := liveGrant{page: r.PathValue("id")}
	g.guest = g.page == ""
	ctx := r.Context()
	err := a.write(ctx, func(tx pgx.Tx) error {
		if g.guest {
			g.digest = shareDigest(r)
			id, _, err := shareAccess(ctx, tx, r, true)
			if err != nil {
				return err
			}
			g.page = id
		} else {
			cookie, _ := r.Cookie(sessionName) // authenticated by a.handle
			g.digest = sessionDigest(cookie.Value)
			var enabled bool
			if err := tx.QueryRow(ctx, `SELECT `+editableShare+` FROM pages p WHERE p.id=$1 AND p.owner_id=$2
                AND p.deleted_at IS NULL FOR UPDATE`, g.page, ownerID(r)).Scan(&enabled); err != nil {
				return pageError(err)
			}
			if !enabled {
				return fail(403, "此页面未开启读写分享")
			}
		}
		if _, err := tx.Exec(ctx, "INSERT INTO live_documents(page_id) VALUES ($1) ON CONFLICT DO NOTHING", g.page); err != nil {
			return err
		}
		return tx.QueryRow(ctx, "SELECT "+roomName+" FROM live_documents WHERE page_id=$1", g.page).Scan(&g.room)
	})
	if err != nil {
		return err
	}
	ticket, err := a.live.issue(g, false)
	if err != nil {
		return err
	}
	return respond(w, 200, M{"room": g.room, "ticket": ticket})
}

const liveRequestLimit = 40 << 20 // JSON document plus a base64-encoded Yjs snapshot

type liveRequest struct {
	Action, Ticket, Room string
	StateOnly            bool
	Seq                  *int64
	Doc                  json.RawMessage
	State                []byte
	timing               *liveTiming
	paragraph            *liveParagraph
	checked              *document
	plainSize            int
}

func (a *App) liveInternal(w http.ResponseWriter, r *http.Request) error {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+a.live.secret)) != 1 {
		return fail(403, "协作服务验证失败")
	}
	var b liveRequest
	if r.Header.Get("X-Thinkflow-Profile") == "1" {
		b.timing = startLiveTiming()
	}
	// Bound both the wire body (in routes) and the decompressed JSON.
	switch r.Header.Get("Content-Encoding") {
	case "gzip":
		reader, err := gzip.NewReader(r.Body)
		if err != nil {
			return fail(400, "协作数据压缩格式无效")
		}
		defer reader.Close()
		r.Body = http.MaxBytesReader(w, reader, liveRequestLimit)
	case "", "identity":
	default:
		return fail(415, "不支持的协作数据编码")
	}
	if err := b.read(r); err != nil {
		return err
	}
	join := b.Action == "join"
	g, err := a.live.access(b.Ticket, b.Room, join)
	if err != nil {
		return err
	}
	b.timing.mark("decode")
	var inspectionErr error
	if b.Action == "commit" && b.paragraph == nil {
		inspectionErr = b.inspect(g.guest)
		b.timing.mark("validate")
	}
	var result M
	var next roomIndex
	ctx := r.Context()
	err = a.write(ctx, func(tx pgx.Tx) error {
		b.timing.mark("queue")
		room, err := authorizeRoom(ctx, tx, g)
		b.timing.mark("authorize")
		if err != nil {
			return err
		}
		result = M{}
		switch b.Action {
		case "join":
			if err = room.snapshot(ctx, tx, result, b.StateOnly); err != nil {
				return err
			}
			result["guest"] = g.guest
			result["gzip"] = true
			result["binaryCommit"] = true
		case "check":
		case "commit", "checkpoint":
			if b.Seq == nil || *b.Seq != room.seq {
				return fail(409, "协作文档已更新，请重新连接")
			}
			if b.Action == "commit" {
				if inspectionErr != nil {
					return inspectionErr
				}
				room.prior = a.live.previousIndex(g.room, room.seq)
				if b.paragraph != nil && !b.applyParagraph(room.prior) {
					// A cache miss does not advance seq. Only this explicit
					// response permits a full retry at the same sequence.
					result["needDoc"] = true
					return nil
				}
				err = room.commit(ctx, tx, b, g.guest)
				next = roomIndex{room: g.room, seq: room.seq, blocks: room.indexed, plainSize: b.plainSize}
			} else {
				err = room.checkpointIndexed(ctx, tx)
			}
			if err != nil {
				return err
			}
		default:
			return fail(400, "无效的协作操作")
		}
		result["seq"] = room.seq
		result["version"] = room.version
		return nil
	})
	if err != nil {
		return err
	}
	if b.timing != nil && b.Action == "commit" {
		b.timing.mark("commit")
		b.timing.ms["total"] = float64(b.timing.last.Sub(b.timing.start)) / float64(time.Millisecond)
		result["timing"] = b.timing.ms
	}
	if next.blocks != nil {
		a.live.rememberIndex(next)
	}
	if join {
		result["permit"], err = a.live.issue(g, true)
		if err != nil {
			return err
		}
	}
	return respond(w, 200, result)
}

// Best effort only. The database transaction has already revoked access,
// including if this notification fails or the client is disconnected.
func (a *App) invalidateRooms(rooms []string) {
	if a.live == nil || len(rooms) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	client := http.Client{Transport: liveTransport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	target := a.live.target.JoinPath("invalidate")
	for _, room := range rooms {
		if ctx.Err() != nil {
			return
		}
		data, _ := json.Marshal(M{"room": room})
		req, err := http.NewRequestWithContext(ctx, "POST", target.String(), bytes.NewReader(data))
		if err != nil {
			return
		}
		req.Header.Set("Authorization", "Bearer "+a.live.secret)
		req.Header.Set("Content-Type", "application/json")
		if res, err := client.Do(req); err == nil {
			res.Body.Close()
		}
	}
}
