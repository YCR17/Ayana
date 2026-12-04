package tunnel

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

/*
  Header-based local routing (PROJECT §6.4): a developer runs
  `ayana-cli link --tag budi --port 3000`, which opens a WebSocket to this hub. A site's local
  tunnel step (only requests with X-Dev-Route: budi reach it) then sends those requests over
  the socket to the developer's localhost and the answers back. Everyone else keeps the
  everyday route.

  The CLI connects to ConnectPath on the edge's visitor port, with a personal API token.
  Messages are JSON: the hub sends {"type":"request"}, the CLI answers {"type":"response"} or
  {"type":"error"} with the same id. Bodies travel base64-encoded, up to MaxBody each way.
*/

// ConnectPath is where `ayana-cli link` connects on the visitor port.
const ConnectPath = "/.well-known/ayana/tunnel"

// MaxBody caps a request or response body through a tunnel.
const MaxBody = 10 << 20

// RequestTimeout is how long a request waits for the developer's machine.
const RequestTimeout = 30 * time.Second

// PingInterval is how often each end pings the other. Proxies in between (Cloudflare and
// cloudflared close idle WebSockets after about 100 s) then never see the tunnel as idle, and
// a peer that vanished without closing is noticed within one interval plus PingTimeout.
var PingInterval = 30 * time.Second

// PingTimeout is how long a ping waits for its pong before the connection is given up.
var PingTimeout = 15 * time.Second

// keepAlive pings ws until stop is closed. A ping without an answer closes the connection, so
// the reader returns and the CLI reconnects (or the hub forgets the laptop). It needs a reader
// running on ws at the same time; both ends always have one.
func keepAlive(ws *websocket.Conn, stop <-chan struct{}) {
	t := time.NewTicker(PingInterval)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			ctx, cancel := context.WithTimeout(context.Background(), PingTimeout)
			err := ws.Ping(ctx)
			cancel()
			if err != nil {
				// The peer stopped answering: a polite close would wait for it too. Cut it.
				_ = ws.CloseNow()
				return
			}
		}
	}
}

// ErrNotConnected means no laptop holds that tunnel right now.
var ErrNotConnected = errors.New("tunnel not connected")

// Message is one frame on the socket, either way.
type Message struct {
	Type    string              `json:"type"` // hello | request | response | error
	ID      string              `json:"id,omitempty"`
	Tunnel  string              `json:"tunnel,omitempty"`
	Method  string              `json:"method,omitempty"`
	Path    string              `json:"path,omitempty"`
	Headers map[string][]string `json:"headers,omitempty"`
	Body    string              `json:"body,omitempty"` // base64
	Status  int                 `json:"status,omitempty"`
	Error   string              `json:"error,omitempty"`
}

// Info describes a connected tunnel, for the dashboard.
type Info struct {
	ID       string    `json:"id"`
	Who      string    `json:"who"`
	Remote   string    `json:"remote"`
	Since    time.Time `json:"since"`
	Requests int64     `json:"requests"`
}

type conn struct {
	info     Info
	ws       *websocket.Conn
	wmu      sync.Mutex
	pmu      sync.Mutex
	pending  map[string]chan Message
	seq      atomic.Int64
	requests atomic.Int64
	done     chan struct{}
}

// Hub holds the connected tunnels, one per tunnel id (a new connection replaces the old).
type Hub struct {
	// Authorize checks the CLI's token and says who it is.
	Authorize func(r *http.Request, token string) (who string, ok bool)
	Log       *slog.Logger

	mu    sync.Mutex
	conns map[string]*conn
}

func NewHub(authorize func(r *http.Request, token string) (string, bool), log *slog.Logger) *Hub {
	return &Hub{Authorize: authorize, Log: log, conns: map[string]*conn{}}
}

func validID(id string) bool {
	if len(id) < 3 || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

// ServeHTTP is the connect endpoint for `ayana-cli link`.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	id := strings.ToLower(r.URL.Query().Get("tunnel"))
	if !validID(id) {
		http.Error(w, "tunnel ids are 3–64 lowercase letters, digits, dots, dashes or underscores", http.StatusBadRequest)
		return
	}
	token := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	who, ok := "", false
	if h.Authorize != nil {
		who, ok = h.Authorize(r, token)
	}
	if !ok {
		http.Error(w, "a personal API token is needed (Profile → Personal API tokens)", http.StatusUnauthorized)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true}) // the CLI is not a browser
	if err != nil {
		return
	}
	ws.SetReadLimit(MaxBody*2 + 1<<20)
	c := &conn{info: Info{ID: id, Who: who, Remote: r.RemoteAddr, Since: time.Now().UTC()}, ws: ws, pending: map[string]chan Message{}, done: make(chan struct{})}

	h.mu.Lock()
	old := h.conns[id]
	h.conns[id] = c
	h.mu.Unlock()
	if old != nil {
		_ = old.ws.Close(websocket.StatusPolicyViolation, "replaced by a newer connection")
	}
	h.logf("tunnel connected", "tunnel", id, "who", who, "from", r.RemoteAddr)
	_ = c.send(r.Context(), Message{Type: "hello", Tunnel: id})

	go keepAlive(ws, c.done) // stops once read returns and done closes
	h.read(c)                // until the socket closes

	h.mu.Lock()
	if h.conns[id] == c {
		delete(h.conns, id)
	}
	h.mu.Unlock()
	close(c.done)
	h.logf("tunnel closed", "tunnel", id)
}

func (h *Hub) logf(msg string, kv ...any) {
	if h.Log != nil {
		h.Log.Info(msg, kv...)
	}
}

func (c *conn) send(ctx context.Context, m Message) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return wsjson.Write(wctx, c.ws, m)
}

func (h *Hub) read(c *conn) {
	ctx := context.Background()
	for {
		var m Message
		if err := wsjson.Read(ctx, c.ws, &m); err != nil {
			c.pmu.Lock()
			for id, ch := range c.pending {
				ch <- Message{Type: "error", ID: id, Error: "tunnel closed"}
				delete(c.pending, id)
			}
			c.pmu.Unlock()
			return
		}
		if m.Type != "response" && m.Type != "error" {
			continue
		}
		c.pmu.Lock()
		ch := c.pending[m.ID]
		delete(c.pending, m.ID)
		c.pmu.Unlock()
		if ch != nil {
			ch <- m
		}
	}
}

// hop-by-hop headers never cross the tunnel.
var hop = map[string]bool{"Connection": true, "Keep-Alive": true, "Proxy-Connection": true, "Te": true, "Trailer": true, "Transfer-Encoding": true, "Upgrade": true}

// Forward sends r (with body, already read) through tunnel id and writes the answer to w.
func (h *Hub) Forward(w http.ResponseWriter, r *http.Request, id string, body []byte) error {
	h.mu.Lock()
	c := h.conns[strings.ToLower(id)]
	h.mu.Unlock()
	if c == nil {
		return ErrNotConnected
	}
	if body == nil && r.Body != nil && r.Body != http.NoBody {
		b, err := io.ReadAll(io.LimitReader(r.Body, MaxBody+1))
		if err != nil {
			return err
		}
		if len(b) > MaxBody {
			return errors.New("request body too big for a tunnel")
		}
		body = b
	}
	hdr := map[string][]string{}
	for k, v := range r.Header {
		if !hop[http.CanonicalHeaderKey(k)] {
			hdr[k] = v
		}
	}
	reqID := strconv.FormatInt(c.seq.Add(1), 36)
	ch := make(chan Message, 1)
	c.pmu.Lock()
	c.pending[reqID] = ch
	c.pmu.Unlock()
	defer func() {
		c.pmu.Lock()
		delete(c.pending, reqID)
		c.pmu.Unlock()
	}()
	if err := c.send(r.Context(), Message{Type: "request", ID: reqID, Method: r.Method, Path: r.URL.RequestURI(), Headers: hdr, Body: base64.StdEncoding.EncodeToString(body)}); err != nil {
		return ErrNotConnected
	}
	c.requests.Add(1)

	timer := time.NewTimer(RequestTimeout)
	defer timer.Stop()
	var m Message
	select {
	case m = <-ch:
	case <-timer.C:
		return errors.New("the developer's machine did not answer in time")
	case <-r.Context().Done():
		return r.Context().Err()
	case <-c.done:
		return ErrNotConnected
	}
	if m.Type == "error" {
		return errors.New(m.Error)
	}
	out, err := base64.StdEncoding.DecodeString(m.Body)
	if err != nil {
		return errors.New("bad body from the tunnel")
	}
	for k, v := range m.Headers {
		if hop[http.CanonicalHeaderKey(k)] || strings.EqualFold(k, "Content-Length") {
			continue
		}
		w.Header()[http.CanonicalHeaderKey(k)] = v
	}
	if m.Status == 0 {
		m.Status = http.StatusOK
	}
	w.WriteHeader(m.Status)
	_, _ = w.Write(out)
	return nil
}

// Connected reports whether a laptop holds tunnel id.
func (h *Hub) Connected(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.conns[strings.ToLower(id)] != nil
}

// Close drops the laptop holding tunnel id; its CLI sees the close and stops reconnecting.
func (h *Hub) Close(id string) bool {
	h.mu.Lock()
	c := h.conns[strings.ToLower(id)]
	h.mu.Unlock()
	if c == nil {
		return false
	}
	_ = c.ws.Close(websocket.StatusNormalClosure, "closed from the dashboard")
	return true
}

// List returns the connected tunnels, newest first.
func (h *Hub) List() []Info {
	h.mu.Lock()
	out := make([]Info, 0, len(h.conns))
	for _, c := range h.conns {
		i := c.info
		i.Requests = c.requests.Load()
		out = append(out, i)
	}
	h.mu.Unlock()
	sort.Slice(out, func(a, b int) bool { return out[a].Since.After(out[b].Since) })
	return out
}
