package router

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ayana/internal/dataplane/auth"
	"ayana/pkg/config"
)

// echo answers with what it received: the path, and some request headers as X-Got-*.
func echo(t *testing.T, name string, hits *atomic.Int64) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			rw.WriteHeader(200)
			return
		}
		if hits != nil {
			hits.Add(1)
		}
		rw.Header().Set("X-Backend", name)
		rw.Header().Set("X-Path", r.URL.Path)
		rw.Header().Set("X-Got-Tenant", r.Header.Get("X-Tenant"))
		rw.Header().Set("X-Got-Debug", r.Header.Get("X-Debug"))
		rw.Header().Set("X-Got-Auth", r.Header.Get("Authorization"))
		rw.Header().Set("Server", "nginx")
		io.WriteString(rw, name)
	}))
	t.Cleanup(s.Close)
	return s
}

func appSite(nodes []config.Node, edges []config.Edge) config.Domain {
	return config.Domain{ID: "app", Host: "app.example.com", Routes: config.RouteGraph{
		Nodes: append([]config.Node{{ID: "router", Kind: config.NodeRouter}}, nodes...),
		Edges: edges,
	}}
}

func up(id, url string) config.Node { return config.Node{ID: id, Kind: config.NodeUpstream, Address: url} }

func e(id, from, to string) config.Edge { return config.Edge{ID: id, From: from, To: to} }

func do(rt http.Handler, method, path string, set func(r *http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://app.example.com"+path, nil)
	if set != nil {
		set(r)
	}
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, r)
	return rec
}

func TestMatchesOnPathMethodQueryAndAddress(t *testing.T) {
	api, admin, web := echo(t, "api", nil), echo(t, "admin", nil), echo(t, "web", nil)
	rt, _ := setup(t, appSite([]config.Node{
		{ID: "mp", Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api, /v2*"},
		{ID: "mq", Kind: config.NodeMatch, MatchOn: config.MatchQuery, Header: "preview"},
		{ID: "mm", Kind: config.NodeMatch, MatchOn: config.MatchMethod, Value: "DELETE"},
		{ID: "mi", Kind: config.NodeMatch, MatchOn: config.MatchIP, Value: "10.0.0.0/8"},
		up("api", api.URL), up("admin", admin.URL), up("web", web.URL),
	}, []config.Edge{
		e("1", "router", "mp"), e("2", "mp", "api"),
		e("3", "router", "mq"), e("4", "mq", "admin"),
		e("5", "router", "mm"), e("6", "mm", "admin"),
		e("7", "router", "mi"), e("8", "mi", "admin"),
		e("9", "router", "web"),
	}))
	cases := []struct {
		method, path, want string
		set                func(*http.Request)
	}{
		{"GET", "/api", "api", nil},
		{"GET", "/api/users", "api", nil},
		{"GET", "/apis", "web", nil}, // a whole segment only
		{"GET", "/v2beta", "api", nil},
		{"GET", "/shop?preview", "admin", nil},
		{"GET", "/shop?preview=1", "admin", nil},
		{"DELETE", "/shop", "admin", nil},
		{"GET", "/shop", "admin", func(r *http.Request) { r.RemoteAddr = "10.1.2.3:5000" }},
		{"GET", "/shop", "web", nil},
	}
	for _, c := range cases {
		rec := do(rt, c.method, c.path, c.set)
		if got := rec.Header().Get("X-Backend"); got != c.want {
			t.Errorf("%s %s: went to %q, want %q", c.method, c.path, got, c.want)
		}
	}
}

func TestScheduleWindow(t *testing.T) {
	n := &node{cfg: config.Node{Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: "22:00", TimeTo: "06:00", TZ: "Asia/Jakarta", Days: []int{1, 2, 3, 4, 5}}}
	prepare(n, nil)
	jkt, _ := time.LoadLocation("Asia/Jakarta")
	at := func(day, h int) time.Time { return time.Date(2026, 6, day, h, 0, 0, 0, jkt) } // 1 June 2026 is a Monday
	if !n.inWindow(at(1, 23)) || !n.inWindow(at(2, 5)) {
		t.Fatal("overnight window: 23:00 and 05:00 are inside")
	}
	if n.inWindow(at(1, 12)) {
		t.Fatal("noon is outside 22:00 to 06:00")
	}
	if n.inWindow(at(6, 23)) {
		t.Fatal("Saturday is not one of its days")
	}
}

func TestRewriteAndHeaders(t *testing.T) {
	b := echo(t, "b", nil)
	rt, _ := setup(t, appSite([]config.Node{
		{ID: "rw", Kind: config.NodeRewrite, StripPrefix: "/api", AddPrefix: "/v1"},
		{ID: "h", Kind: config.NodeHeaders,
			SetRequest: map[string]string{"X-Tenant": "acme"}, RemoveRequest: []string{"X-Debug"},
			SetResponse: map[string]string{"X-Frame-Options": "DENY"}, RemoveResponse: []string{"Server"}},
		up("b", b.URL),
	}, []config.Edge{e("1", "router", "rw"), e("2", "rw", "h"), e("3", "h", "b")}))

	rec := do(rt, "GET", "/api/users", func(r *http.Request) { r.Header.Set("X-Debug", "1") })
	if p := rec.Header().Get("X-Path"); p != "/v1/users" {
		t.Fatalf("path should be rewritten to /v1/users, got %q", p)
	}
	if rec.Header().Get("X-Got-Tenant") != "acme" || rec.Header().Get("X-Got-Debug") != "" {
		t.Fatalf("request headers: tenant %q debug %q", rec.Header().Get("X-Got-Tenant"), rec.Header().Get("X-Got-Debug"))
	}
	if rec.Header().Get("Server") != "" || rec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("answer headers: server %q frame %q", rec.Header().Get("Server"), rec.Header().Get("X-Frame-Options"))
	}
	for in, want := range map[string]string{"/api": "/v1/", "/apis": "/v1/apis", "/other": "/v1/other"} {
		if got := rewritePath(in, "/api", "/v1"); got != want {
			t.Errorf("rewrite %s: %s, want %s", in, got, want)
		}
	}
}

func TestFailoverBalanceAndRetry(t *testing.T) {
	var badHits, aHits, bHits atomic.Int64
	bad := backend(t, "bad", 503, &badHits)
	a, b := echo(t, "a", &aHits), echo(t, "b", &bHits)

	// Failover: the first answers 503, the second takes over and the visitor never sees it.
	rt, _ := setup(t, appSite([]config.Node{{ID: "f", Kind: config.NodeFailover}, up("bad", bad.URL), up("a", a.URL)},
		[]config.Edge{e("1", "router", "f"), e("2", "f", "bad"), e("3", "f", "a")}))
	if rec := do(rt, "GET", "/", nil); rec.Code != 200 || rec.Header().Get("X-Backend") != "a" {
		t.Fatalf("failover: %d from %q", rec.Code, rec.Header().Get("X-Backend"))
	}

	// Balance, round robin: both get traffic.
	rt, _ = setup(t, appSite([]config.Node{{ID: "lb", Kind: config.NodeBalance}, up("a", a.URL), up("b", b.URL)},
		[]config.Edge{e("1", "router", "lb"), e("2", "lb", "a"), e("3", "lb", "b")}))
	aHits.Store(0)
	bHits.Store(0)
	for range 10 {
		do(rt, "GET", "/", nil)
	}
	if aHits.Load() != 5 || bHits.Load() != 5 {
		t.Fatalf("round robin: a %d, b %d", aHits.Load(), bHits.Load())
	}

	// Balance, sticky: one visitor stays on one service.
	rt, _ = setup(t, appSite([]config.Node{{ID: "lb", Kind: config.NodeBalance, Balance: config.BalanceSticky}, up("a", a.URL), up("b", b.URL)},
		[]config.Edge{e("1", "router", "lb"), e("2", "lb", "a"), e("3", "lb", "b")}))
	first := do(rt, "GET", "/", nil).Header().Get("X-Backend")
	for range 5 {
		if got := do(rt, "GET", "/", nil).Header().Get("X-Backend"); got != first {
			t.Fatalf("sticky: %q then %q", first, got)
		}
	}

	// Retry: a service that fails twice, then answers.
	var calls atomic.Int64
	flaky := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return
		}
		if calls.Add(1) <= 2 {
			rw.WriteHeader(502)
			return
		}
		io.WriteString(rw, "ok")
	}))
	t.Cleanup(flaky.Close)
	rt, _ = setup(t, appSite([]config.Node{{ID: "r", Kind: config.NodeRetry, Retries: 2, TimeoutMs: 2000}, up("f", flaky.URL)},
		[]config.Edge{e("1", "router", "r"), e("2", "r", "f")}))
	if rec := do(rt, "GET", "/", nil); rec.Code != 200 || calls.Load() != 3 {
		t.Fatalf("retry: %d after %d calls", rec.Code, calls.Load())
	}
	calls.Store(0)
	if rec := do(rt, "POST", "/", nil); rec.Code != 502 || calls.Load() != 1 {
		t.Fatalf("a POST is not tried again: %d after %d calls", rec.Code, calls.Load())
	}
}

func TestRouteLimitLoginCache(t *testing.T) {
	var hits atomic.Int64
	b := echo(t, "b", &hits)

	rt, _ := setup(t, appSite([]config.Node{{ID: "l", Kind: config.NodeLimit, LimitRPS: 1, LimitBurst: 1}, up("b", b.URL)},
		[]config.Edge{e("1", "router", "l"), e("2", "l", "b")}))
	if do(rt, "GET", "/", nil).Code != 200 || do(rt, "GET", "/", nil).Code != 429 {
		t.Fatal("limit: the second request within the second should get 429")
	}

	hash, _ := auth.HashPassword("open-sesame")
	rt, _ = setup(t, appSite([]config.Node{{ID: "in", Kind: config.NodeLogin, LoginUser: "ops", LoginHash: hash}, up("b", b.URL)},
		[]config.Edge{e("1", "router", "in"), e("2", "in", "b")}))
	if rec := do(rt, "GET", "/", nil); rec.Code != 401 || !strings.HasPrefix(rec.Header().Get("WWW-Authenticate"), "Basic") {
		t.Fatalf("login: want a 401 prompt, got %d", rec.Code)
	}
	if do(rt, "GET", "/", func(r *http.Request) { r.SetBasicAuth("ops", "wrong") }).Code != 401 {
		t.Fatal("login: a wrong password gets in")
	}
	rec := do(rt, "GET", "/", func(r *http.Request) { r.SetBasicAuth("ops", "open-sesame") })
	if rec.Code != 200 || rec.Header().Get("X-Got-Auth") != "" {
		t.Fatalf("login: %d, the service saw %q", rec.Code, rec.Header().Get("X-Got-Auth"))
	}

	hits.Store(0)
	rt, _ = setup(t, appSite([]config.Node{{ID: "c", Kind: config.NodeCache, CacheTTLS: 60}, up("b", b.URL)},
		[]config.Edge{e("1", "router", "c"), e("2", "c", "b")}))
	do(rt, "GET", "/page", nil)
	if rec := do(rt, "GET", "/page", nil); rec.Header().Get("Ayana-Cache") != "HIT" || hits.Load() != 1 {
		t.Fatalf("cache: %q after %d calls", rec.Header().Get("Ayana-Cache"), hits.Load())
	}
}

// A request already on its way when a config change removes its service still reaches it:
// the change never fails requests in flight.
func TestChangeKeepsRequestsInFlight(t *testing.T) {
	a, b := echo(t, "a", nil), echo(t, "b", nil)
	slowToA := appSite([]config.Node{{ID: "f", Kind: config.NodeChaos, LatencyMs: 300}, up("a", a.URL)}, []config.Edge{e("1", "router", "f"), e("2", "f", "a")})
	rt, _ := setup(t, slowToA)
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- do(rt, "GET", "/", nil) }()
	time.Sleep(80 * time.Millisecond) // the request is in the fault's delay, on the old table
	toB := appSite([]config.Node{up("b", b.URL)}, []config.Edge{e("1", "router", "b")})
	toB.Defaults()
	rt.Swap([]config.Domain{toB}, nil) // a's service leaves the pool
	rec := <-done
	if rec.Code != 200 || rec.Header().Get("X-Backend") != "a" {
		t.Fatalf("the request in flight got %d from %q, want 200 from a", rec.Code, rec.Header().Get("X-Backend"))
	}
	if got := do(rt, "GET", "/", nil).Header().Get("X-Backend"); got != "b" {
		t.Fatalf("new requests go to %q, want b", got)
	}
}

func TestMaintenanceAndWaitroom(t *testing.T) {
	b := echo(t, "b", nil)
	rt, _ := setup(t, appSite([]config.Node{{ID: "m", Kind: config.NodeMaintenance, MockBody: "Upgrading <db>", AllowIPs: []string{"10.0.0.0/8"}}, up("b", b.URL)},
		[]config.Edge{e("1", "router", "m"), e("2", "m", "b")}))
	rec := do(rt, "GET", "/", nil)
	if rec.Code != 503 || !strings.Contains(rec.Body.String(), "Upgrading &lt;db&gt;") {
		t.Fatalf("maintenance: %d %s", rec.Code, rec.Body.String())
	}
	if do(rt, "GET", "/", func(r *http.Request) { r.RemoteAddr = "10.9.9.9:1" }).Header().Get("X-Backend") != "b" {
		t.Fatal("maintenance: a listed address should pass")
	}

	release := make(chan struct{})
	var inside sync.WaitGroup
	inside.Add(1)
	var once sync.Once
	slow := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return
		}
		once.Do(inside.Done)
		<-release
	}))
	t.Cleanup(slow.Close)
	rt, _ = setup(t, appSite([]config.Node{{ID: "w", Kind: config.NodeWaitroom, MaxActive: 1}, up("s", slow.URL)},
		[]config.Edge{e("1", "router", "w"), e("2", "w", "s")}))
	done := make(chan int)
	go func() { done <- do(rt, "GET", "/", nil).Code }()
	inside.Wait()
	if rec := do(rt, "GET", "/", nil); rec.Code != 503 || rec.Header().Get("Refresh") == "" {
		t.Fatalf("waiting room: the second visitor should wait, got %d", rec.Code)
	}
	close(release)
	if code := <-done; code != 200 {
		t.Fatalf("waiting room: the first visitor got %d", code)
	}
}
