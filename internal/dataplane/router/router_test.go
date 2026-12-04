package router

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"ayana/internal/dataplane/upstream"
	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

func w(n int) *int { return &n }

func backend(t *testing.T, name string, status int, hits *atomic.Int64) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" || strings.HasPrefix(r.UserAgent(), "ayana-health") {
			rw.WriteHeader(200)
			return
		}
		if hits != nil {
			hits.Add(1)
		}
		rw.Header().Set("Content-Type", "application/json")
		rw.Header().Set("X-Backend", name)
		rw.WriteHeader(status)
		io.WriteString(rw, `{"from":"`+name+`","stack_trace":"secret"}`)
	}))
	t.Cleanup(s.Close)
	return s
}

func setup(t *testing.T, d config.Domain, svcs ...config.Service) (*Router, *telemetry.Hub) {
	t.Helper()
	pool := upstream.NewPool()
	t.Cleanup(pool.Close)
	hub := telemetry.New(100)
	rt := New(pool, hub)
	d.Defaults()
	rt.Swap([]config.Domain{d}, svcs)
	return rt, hub
}

func get(rt http.Handler, host, path string, hdr ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "http://"+host+path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		r.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, r)
	return rec
}

func svc(id, url string) config.Service {
	return config.Service{ID: id, Name: id, URL: url, HealthPath: "/healthz", IntervalS: 3600, TimeoutS: 1}
}

func TestPlaceholderWhenNoRoute(t *testing.T) {
	rt, hub := setup(t, config.Domain{ID: "shop", Host: "shop.example.com"})
	rec := get(rt, "shop.example.com", "/")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "Coming soon") {
		t.Fatalf("want coming soon page, got %d %s", rec.Code, rec.Body.String())
	}
	if get(rt, "other.example.com", "/").Code != http.StatusMisdirectedRequest {
		t.Fatal("unknown host should get 421")
	}
	if r := hub.Recent("shop", 5); len(r) != 1 || r[0].Upstream != "placeholder" {
		t.Fatalf("request should be recorded: %+v", r)
	}
}

func TestSplitRetryAndMatch(t *testing.T) {
	var badHits, goodHits, devHits atomic.Int64
	bad := backend(t, "bad", 502, &badHits)
	good := backend(t, "good", 200, &goodHits)
	dev := backend(t, "dev", 200, &devHits)

	d := config.Domain{ID: "app", Host: "app.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{
			{ID: "router", Kind: config.NodeRouter},
			{ID: "m", Kind: config.NodeMatch, Header: "X-Dev-Route", Value: "budi"},
			{ID: "devup", Kind: config.NodeUpstream, Address: dev.URL},
			{ID: "split", Kind: config.NodeSplitter},
			{ID: "a", Kind: config.NodeUpstream, ServiceID: "svc_bad"},
			{ID: "b", Kind: config.NodeUpstream, ServiceID: "svc_good"},
		},
		Edges: []config.Edge{
			{ID: "e0", From: "router", To: "m"},
			{ID: "e1", From: "m", To: "devup"},
			{ID: "e2", From: "router", To: "split"},
			{ID: "e3", From: "split", To: "a", Weight: w(50)},
			{ID: "e4", From: "split", To: "b", Weight: w(50)},
		},
	}}
	rt, hub := setup(t, d, svc("svc_bad", bad.URL), svc("svc_good", good.URL))

	for i := 0; i < 20; i++ {
		rec := get(rt, "app.example.com", "/api")
		if rec.Code != 200 || rec.Header().Get("X-Backend") != "good" {
			t.Fatalf("request %d: passive retry should hide the 502, got %d from %q", i, rec.Code, rec.Header().Get("X-Backend"))
		}
	}
	if badHits.Load() == 0 {
		t.Fatal("the bad backend should have been tried")
	}

	if rec := get(rt, "app.example.com", "/", "X-Dev-Route", "budi"); rec.Header().Get("X-Backend") != "dev" {
		t.Fatalf("header match should go to dev, got %q", rec.Header().Get("X-Backend"))
	}
	if devHits.Load() != 1 {
		t.Fatalf("dev hits %d", devHits.Load())
	}
	// Stats only count finished seconds, so here we check the branch was recorded at all.
	if _, ok := hub.EdgeStats("app")["e4"]; !ok {
		t.Fatal("edge stats should include the good branch")
	}
}

func TestSwapIsAtomicAndKeepsServing(t *testing.T) {
	a := backend(t, "a", 200, nil)
	b := backend(t, "b", 200, nil)
	route := func(to string) config.Domain {
		return config.Domain{ID: "app", Host: "app.example.com", Routes: config.RouteGraph{
			Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: to}},
			Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
		}}
	}
	rt, _ := setup(t, route(a.URL))
	if get(rt, "app.example.com", "/").Header().Get("X-Backend") != "a" {
		t.Fatal("before swap: a")
	}
	d := route(b.URL)
	d.Defaults()
	rt.Swap([]config.Domain{d}, nil)
	if get(rt, "app.example.com", "/").Header().Get("X-Backend") != "b" {
		t.Fatal("after swap: b")
	}
}

// cloudflared on the same machine: Ayana must see the visitor, HTTPS and the public host,
// and pass them on to the service.
func TestBehindCloudflared(t *testing.T) {
	var got http.Header
	var gotHost string
	svcSrv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return
		}
		got, gotHost = r.Header.Clone(), r.Host
	}))
	defer svcSrv.Close()

	d := config.Domain{ID: "shop", Host: "shop.example.com", Access: "tunnel", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: svcSrv.URL}},
		Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
	}}
	d.Pipeline.RateLimit = config.RateLimit{Enabled: true, RPS: 1, Burst: 1, Key: "ip", Status: 429}
	rt, hub := setup(t, d)

	send := func(visitor string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "http://shop.example.com/cart", nil)
		r.RemoteAddr = "127.0.0.1:50000" // cloudflared
		r.Header.Set("CF-Connecting-IP", visitor)
		r.Header.Set("X-Forwarded-Proto", "https")
		r.Header.Set("CF-IPCountry", "ID")
		r.Header.Set("CF-Ray", "8f2c-SIN")
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, r)
		return rec
	}

	if rec := send("103.47.132.18"); rec.Code != 200 {
		t.Fatalf("first visitor: %d %s", rec.Code, rec.Body.String())
	}
	if got.Get("X-Forwarded-For") != "103.47.132.18" || got.Get("X-Forwarded-Proto") != "https" || gotHost != "shop.example.com" {
		t.Fatalf("service saw XFF=%q proto=%q host=%q", got.Get("X-Forwarded-For"), got.Get("X-Forwarded-Proto"), gotHost)
	}
	// Each visitor has their own rate limit, even though all arrive from 127.0.0.1.
	if rec := send("36.68.201.4"); rec.Code != 200 {
		t.Fatalf("a different visitor must not share the first one's bucket: %d", rec.Code)
	}
	r := hub.Recent("shop", 1)[0]
	if r.ClientIP != "36.68.201.4" || r.Country != "ID" || r.Scheme != "https" || !r.ViaProxy || r.CFRay != "8f2c-SIN" {
		t.Fatalf("recorded %+v", r)
	}

	// A tunnel that rewrites Host to localhost is counted, so the dashboard can warn.
	bad := httptest.NewRequest("GET", "http://localhost:8080/", nil)
	bad.RemoteAddr = "127.0.0.1:50001"
	bad.Header.Set("CF-Connecting-IP", "36.68.201.4")
	rt.ServeHTTP(httptest.NewRecorder(), bad)
	if rt.Misrouted()["localhost:8080"] != 1 {
		t.Fatalf("misrouted: %v", rt.Misrouted())
	}

	// Someone on this machine opening localhost:8080 directly is not a tunnel problem.
	direct := httptest.NewRequest("GET", "http://localhost:8080/", nil)
	direct.RemoteAddr = "127.0.0.1:50002"
	rt.ServeHTTP(httptest.NewRecorder(), direct)
	if rt.Misrouted()["localhost:8080"] != 1 {
		t.Fatalf("a direct local visit must not count as misrouted: %v", rt.Misrouted())
	}
}

func TestWildcardAndPortSites(t *testing.T) {
	a := backend(t, "wild", 200, nil)
	b := backend(t, "ip", 200, nil)
	route := func(id, host, to string) config.Domain {
		d := config.Domain{ID: id, Host: host, Routes: config.RouteGraph{
			Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: to}},
			Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
		}}
		d.Defaults()
		return d
	}
	pool := upstream.NewPool()
	defer pool.Close()
	rt := New(pool, telemetry.New(10))
	rt.Swap([]config.Domain{route("w", "*.preview.example.com", a.URL), route("i", "10.0.0.5:8080", b.URL)}, nil)

	if got := get(rt, "pr-42.preview.example.com", "/").Header().Get("X-Backend"); got != "wild" {
		t.Fatalf("wildcard: %q", got)
	}
	if got := get(rt, "10.0.0.5:8080", "/").Header().Get("X-Backend"); got != "ip" {
		t.Fatalf("ip:port: %q", got)
	}
	if get(rt, "preview.example.com", "/").Code != http.StatusMisdirectedRequest {
		t.Fatal("*.preview.example.com must not match the bare name")
	}
}

func TestMockRedirectRateLimitAndSanitizer(t *testing.T) {
	broken := backend(t, "broken", 500, nil)
	d := config.Domain{ID: "x", Host: "x.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{
			{ID: "router", Kind: config.NodeRouter},
			{ID: "m", Kind: config.NodeMatch, Header: "X-Case", Value: "mock"},
			{ID: "mock", Kind: config.NodeMock, MockStatus: 201, MockBody: `{"ok":true}`},
			{ID: "r", Kind: config.NodeMatch, Header: "X-Case", Value: "redirect"},
			{ID: "redir", Kind: config.NodeRedirect, RedirectURL: "https://new.example.com", RedirectCode: 308, KeepPath: true},
			{ID: "u", Kind: config.NodeUpstream, Address: broken.URL},
		},
		Edges: []config.Edge{
			{ID: "e1", From: "router", To: "m"}, {ID: "e2", From: "m", To: "mock"},
			{ID: "e3", From: "router", To: "r"}, {ID: "e4", From: "r", To: "redir"},
			{ID: "e5", From: "router", To: "u"},
		},
	}}
	d.Pipeline.Sanitizer.Enabled = true
	d.Sanitizer = []config.SanitizerRule{{MatchStatus: []int{500}, MatchContentType: "application/json", Action: "mutate_json", Operations: []config.Operation{{Op: "delete", Path: "stack_trace"}}}}
	rt, hub := setup(t, d)

	if rec := get(rt, "x.example.com", "/", "X-Case", "mock"); rec.Code != 201 || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("mock: %d %s", rec.Code, rec.Body.String())
	}
	if rec := get(rt, "x.example.com", "/p?q=1", "X-Case", "redirect"); rec.Code != 308 || rec.Header().Get("Location") != "https://new.example.com/p?q=1" {
		t.Fatalf("redirect: %d %s", rec.Code, rec.Header().Get("Location"))
	}
	rec := get(rt, "x.example.com", "/")
	if rec.Code != 500 || strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("sanitizer should hide the stack trace: %s", rec.Body.String())
	}
	if r := hub.Recent("x", 1)[0]; !r.Sanitized || !strings.Contains(r.RawResponse, "secret") {
		t.Fatalf("raw error kept for forensics: %+v", r)
	}

	d.Pipeline.RateLimit = config.RateLimit{Enabled: true, RPS: 1, Burst: 1, Key: "ip", Status: 429}
	rt.Swap([]config.Domain{d}, nil)
	get(rt, "x.example.com", "/", "X-Case", "mock")
	if rec := get(rt, "x.example.com", "/", "X-Case", "mock"); rec.Code != 429 {
		t.Fatalf("second request in the same second should be limited, got %d", rec.Code)
	}
}
