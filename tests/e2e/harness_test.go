// Package e2e runs real traffic through the whole engine, in process: the control-plane API
// saves routes exactly as the dashboard does (POST /v1/changeset), the router answers on a
// real TCP port, and real HTTP backends write down every request they get. Each request
// carries X-Req-Id, so it is followed from the client, through the edge (its ray record), to
// the backend that answered it.
//
// go test ./tests/e2e/ runs it; -short skips it.
package e2e

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ayana/internal/controlplane/api"
	"ayana/internal/dataplane/router"
	"ayana/internal/dataplane/upstream"
	"ayana/internal/store"
	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

const (
	siteHost = "traffic.test"
	token    = "e2e-test-token"
)

/* ---------------- backends ---------------- */

// hit is one request as a backend received it.
type hit struct {
	Backend string
	Method  string
	Path    string
	Query   string
	Header  http.Header
	BodySum string
}

// backend is a real HTTP service that records everything it is sent. It can be stopped and
// started again on the same address, to take it down in the middle of traffic.
type backend struct {
	name string
	addr string
	e    *edge

	mu    sync.Mutex
	srv   *http.Server
	calls int
	act   int
	peak  int
	delay time.Duration
}

func (b *backend) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("User-Agent") == "ayana-health/0.1" {
		w.WriteHeader(200)
		return
	}
	body, _ := io.ReadAll(r.Body)
	id := r.Header.Get("X-Req-Id")
	attempt := b.e.record(id, hit{Backend: b.name, Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery, Header: r.Header.Clone(), BodySum: sum(body)})

	b.mu.Lock()
	b.calls++
	b.act++
	b.peak = max(b.peak, b.act)
	wait := b.delay
	b.mu.Unlock()
	if ms := r.URL.Query().Get("ms"); ms != "" {
		n, _ := strconv.Atoi(ms)
		wait = time.Duration(n) * time.Millisecond
	}
	select {
	case <-time.After(wait):
	case <-r.Context().Done():
	}
	b.mu.Lock()
	b.act--
	b.mu.Unlock()

	// X-Fail-Attempts: N makes the first N tries of one request fail with 502.
	failFor, _ := strconv.Atoi(r.Header.Get("X-Fail-Attempts"))
	status := 200
	if attempt <= failFor {
		status = 502
	}
	if status == 200 && b.page(w, r) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Backend", b.name)
	w.Header().Set("Server", "nginx")
	w.Header().Set("Cache-Control", "public, max-age=60")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"from":%q,"path":%q}`, b.name, r.URL.Path)
}

// pageHTML is the page the backends serve; its links point at /assets and an internal host.
const pageHTML = `<html><link href="/assets/app.css"><script src="/assets/app.js"></script><a href="http://internal:8080/next">next</a></html>`

// page answers the paths that look like a real app: HTML, an image, a gzip page, a redirect
// with a cookie. Everything else gets the JSON echo.
func (b *backend) page(w http.ResponseWriter, r *http.Request) bool {
	h := w.Header()
	h.Set("X-Backend", b.name)
	switch {
	case strings.HasPrefix(r.URL.Path, "/page"):
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("ETag", `"page-v1"`)
		io.WriteString(w, pageHTML)
	case strings.HasPrefix(r.URL.Path, "/img"):
		h.Set("Content-Type", "image/png")
		io.WriteString(w, pageHTML) // bytes that would match the rules, in a type they must not touch
	case strings.HasPrefix(r.URL.Path, "/gz"):
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		io.WriteString(zw, pageHTML)
		zw.Close()
		h.Set("Content-Type", "text/html")
		h.Set("Content-Encoding", "gzip") // sent even unasked, as some services do
		w.Write(buf.Bytes())
	case r.URL.Path == "/login":
		h.Add("Set-Cookie", "sid=1; Path=/app; HttpOnly")
		h.Set("Location", "/app/dashboard")
		w.WriteHeader(302)
	case strings.HasPrefix(r.URL.Path, "/text"):
		b.text(w, r)
	default:
		return false
	}
	return true
}

// text answers exactly what the query asks for, so a test can make any answer:
//
//	body=…  the body (repeat=N repeats it)   ct=…  Content-Type (text/plain)
//	status=N                                 enc=gzip|br  packed (br: bytes nobody can read)
//	stream=1  flush before the body, so there is no Content-Length
//	etag=1    ETag and Last-Modified, and 304 to a request that has them
func (b *backend) text(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	h := w.Header()
	body := q.Get("body")
	if n, _ := strconv.Atoi(q.Get("repeat")); n > 1 {
		body = strings.Repeat(body, n)
	}
	if q.Get("etag") == "1" {
		h.Set("ETag", `"v1"`)
		h.Set("Last-Modified", "Mon, 01 Jun 2026 00:00:00 GMT")
		if r.Header.Get("If-None-Match") == `"v1"` || r.Header.Get("If-Modified-Since") != "" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	ct := q.Get("ct")
	if ct == "" {
		ct = "text/plain"
	}
	h.Set("Content-Type", ct)
	out := []byte(body)
	switch q.Get("enc") {
	case "gzip":
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		io.WriteString(zw, body)
		zw.Close()
		out = buf.Bytes()
		h.Set("Content-Encoding", "gzip")
	case "br":
		out = []byte("\x1b\x00opaque")
		h.Set("Content-Encoding", "br")
	}
	status, _ := strconv.Atoi(q.Get("status"))
	if status == 0 {
		status = 200
	}
	if q.Get("stream") == "1" {
		w.WriteHeader(status)
		w.(http.Flusher).Flush()
	} else {
		w.WriteHeader(status)
	}
	w.Write(out)
}

func (b *backend) start(t *testing.T) {
	t.Helper()
	var ln net.Listener
	var err error
	for i := 0; i < 50; i++ { // the port may take a moment to be free again after stop
		if ln, err = net.Listen("tcp", b.addr); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("backend %s: %v", b.name, err)
	}
	b.addr = ln.Addr().String()
	srv := &http.Server{Handler: b}
	b.mu.Lock()
	b.srv = srv
	b.mu.Unlock()
	go func() { _ = srv.Serve(ln) }()
}

func (b *backend) stop() {
	b.mu.Lock()
	srv := b.srv
	b.mu.Unlock()
	_ = srv.Close() // closes open connections too: in-flight requests fail like a crash
}

func (b *backend) stats() (calls, peak int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.calls, b.peak
}

func (b *backend) reset() {
	b.mu.Lock()
	b.calls, b.peak, b.delay = 0, 0, 0
	b.mu.Unlock()
}

func (b *backend) setDelay(d time.Duration) {
	b.mu.Lock()
	b.delay = d
	b.mu.Unlock()
}

func (b *backend) url() string { return "http://" + b.addr }

/* ---------------- the edge ---------------- */

// edge is one engine: store, API, router and upstream pool, with three backends A, B, C
// registered as services (health checked every 2 s).
type edge struct {
	t      *testing.T
	store  *store.Store // what the edge keeps, to check what it stores (never what it answers)
	api    *httptest.Server
	proxy  *httptest.Server
	client *http.Client
	site   config.Domain
	be     map[string]*backend
	svc    map[string]string // backend name → service id

	seenMu sync.Mutex
	seen   map[string][]hit
}

func newEdge(t *testing.T) *edge {
	t.Helper()
	if testing.Short() {
		t.Skip("end-to-end traffic: skipped with -short")
	}
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	pool := upstream.NewPool()
	t.Cleanup(pool.Close)
	hub := telemetry.New(5000)
	rt := router.New(pool, hub)
	srv := &api.Server{Store: st, Router: rt, Pool: pool, Hub: hub, Token: token, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := srv.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	e := &edge{
		t:      t,
		store:  st,
		api:    httptest.NewServer(srv.Handler()),
		proxy:  httptest.NewServer(rt),
		client: &http.Client{
			Transport:     &http.Transport{MaxIdleConnsPerHost: 64},
			Timeout:       20 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, // see redirects as they are
		},
		be:     map[string]*backend{},
		svc:    map[string]string{},
		seen:   map[string][]hit{},
	}
	t.Cleanup(e.proxy.Close)
	t.Cleanup(e.api.Close)

	for _, name := range []string{"A", "B", "C"} {
		b := &backend{name: name, addr: "127.0.0.1:0", e: e}
		b.start(t)
		t.Cleanup(b.stop)
		e.be[name] = b
		var s config.Service
		e.apiJSON("POST", "/v1/services", config.Service{Name: "svc-" + name, URL: b.url(), HealthPath: "/healthz", IntervalS: 2, TimeoutS: 1}, 201, &s)
		e.svc[name] = s.ID
	}
	e.apiJSON("POST", "/v1/domains", config.Domain{Host: siteHost, Cert: config.Cert{Mode: "none"}}, 201, &e.site)
	return e
}

func (e *edge) record(id string, h hit) int {
	e.seenMu.Lock()
	defer e.seenMu.Unlock()
	e.seen[id] = append(e.seen[id], h)
	return len(e.seen[id])
}

func (e *edge) hits(id string) []hit {
	e.seenMu.Lock()
	defer e.seenMu.Unlock()
	return append([]hit(nil), e.seen[id]...)
}

func (e *edge) resetBackends() {
	for _, b := range e.be {
		b.reset()
	}
}

// apiCall sends one request to the control plane, as the dashboard would.
func (e *edge) apiCall(method, path string, body any) (int, []byte) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.api.URL+path, rd)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := e.client.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	return res.StatusCode, out
}

func (e *edge) apiJSON(method, path string, body any, want int, out any) {
	e.t.Helper()
	code, raw := e.apiCall(method, path, body)
	if code != want {
		e.t.Fatalf("%s %s: %d %s", method, path, code, raw)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			e.t.Fatalf("%s %s: %v", method, path, err)
		}
	}
}

// route saves the site's routes through the changeset endpoint the dashboard's Save uses. The
// router node is added; nodes default to position 0,0.
func (e *edge) route(nodes []config.Node, edges []config.Edge) {
	e.t.Helper()
	if code, raw := e.tryRoute(nodes, edges); code != 200 {
		e.t.Fatalf("save refused: %d %s", code, raw)
	}
}

func (e *edge) tryRoute(nodes []config.Node, edges []config.Edge) (int, []byte) {
	e.t.Helper()
	d := e.site
	d.Routes = config.RouteGraph{Nodes: append([]config.Node{{ID: "router", Kind: config.NodeRouter}}, nodes...), Edges: edges}
	code, raw := e.apiCall("POST", "/v1/changeset", map[string]any{"summary": "e2e", "sites": []config.Domain{d}})
	if code == 200 {
		var out struct {
			Sites []config.Domain `json:"sites"`
		}
		_ = json.Unmarshal(raw, &out)
		for _, s := range out.Sites {
			if s.ID == e.site.ID {
				e.site = s
			}
		}
	}
	return code, raw
}

// up is a route end at one of the backends, by its registered service.
func (e *edge) up(id, name string) config.Node {
	return config.Node{ID: id, Kind: config.NodeUpstream, ServiceID: e.svc[name]}
}

func cable(id, from, to string) config.Edge { return config.Edge{ID: id, From: from, To: to} }

/* ---------------- visitors ---------------- */

type req struct {
	Method string
	Path   string
	Header map[string]string
	Body   string
}

type res struct {
	ID     string
	Status int
	From   string // X-Backend of the answer
	Ray    string
	Header http.Header
	Body   string
	Got    []hit // what the backends received for this request
}

var reqSeq atomic.Int64

// send is one visitor request through the edge's proxy port.
func (e *edge) send(r req) res {
	e.t.Helper()
	if r.Method == "" {
		r.Method = "GET"
	}
	if r.Path == "" {
		r.Path = "/"
	}
	id := "r" + strconv.FormatInt(reqSeq.Add(1), 10)
	var body io.Reader
	if r.Body != "" || r.Method == "POST" || r.Method == "PUT" {
		body = bytes.NewBufferString(r.Body)
	}
	hr, _ := http.NewRequest(r.Method, e.proxy.URL+r.Path, body)
	hr.Host = siteHost
	hr.Header.Set("X-Req-Id", id)
	for k, v := range r.Header {
		hr.Header.Set(k, v)
	}
	out, err := e.client.Do(hr)
	if err != nil {
		e.t.Errorf("request %s %s: %v", r.Method, r.Path, err)
		return res{ID: id}
	}
	defer out.Body.Close()
	b, _ := io.ReadAll(out.Body)
	return res{ID: id, Status: out.StatusCode, From: out.Header.Get("X-Backend"), Ray: out.Header.Get("Ayana-Ray"), Header: out.Header, Body: string(b), Got: e.hits(id)}
}

// many sends n requests, at most conc at a time; mk builds the i-th one.
func (e *edge) many(n, conc int, mk func(i int) req) []res {
	out := make([]res, n)
	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < conc; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1)) - 1
				if i >= n {
					return
				}
				out[i] = e.send(mk(i))
			}
		}()
	}
	wg.Wait()
	return out
}

// rayRecord is what the edge wrote down about one request.
func (e *edge) rayRecord(ray string) telemetry.Record {
	e.t.Helper()
	var rec telemetry.Record
	e.apiJSON("GET", "/v1/requests/"+ray, nil, 200, &rec)
	return rec
}

/* ---------------- small helpers ---------------- */

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:8])
}

func count(rs []res, f func(res) bool) int {
	n := 0
	for _, r := range rs {
		if f(r) {
			n++
		}
	}
	return n
}

func from(name string) func(res) bool { return func(r res) bool { return r.From == name } }

func status(code int) func(res) bool { return func(r res) bool { return r.Status == code } }

func xff(ip string) map[string]string { return map[string]string{"X-Forwarded-For": ip} }
