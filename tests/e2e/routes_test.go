package e2e

import (
	"context"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ayana/pkg/config"
)

/*
  More of the engine, from the outside: a match and a shadow copy further along a route, the
  body rewrite in detail, a route change while requests are on their way, overnight time
  windows, the test request and the request log, and a login step's password at rest.
*/

// text is a path to the backends' /text endpoint, which answers what the query asks for.
func text(q url.Values) string { return "/text?" + q.Encode() }

/* ---------------- a match or a copy further along a route ---------------- */

func TestMatchFurtherAlong(t *testing.T) {
	e := newEdge(t)
	// router → Headers → If path /api: matches → B, otherwise → A
	e.route([]config.Node{
		{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-Tenant": "acme"}},
		{ID: "m", Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api"},
		e.up("a", "A"), e.up("b", "B"),
	}, []config.Edge{cable("e1", "router", "h"), cable("e2", "h", "m"), cable("e3", "m", "b"), {ID: "e4", From: "m", To: "a", Branch: config.BranchElse}})

	rs := e.many(300, 20, func(i int) req { return req{Path: []string{"/api/x", "/shop", "/apis"}[i%3]} })
	for i, r := range rs {
		want := []string{"B", "A", "A"}[i%3]
		if r.Status != 200 || r.From != want || len(r.Got) != 1 || r.Got[0].Header.Get("X-Tenant") != "acme" {
			t.Fatalf("request %d (%s): %d from %q, want %s (and the header step before it)", i, []string{"/api/x", "/shop", "/apis"}[i%3], r.Status, r.From, want)
		}
	}
	if rec := e.rayRecord(rs[0].Ray); strings.Join(rec.Edges, ">") != "e1>e2>e3" {
		t.Fatalf("a match is recorded with its cable: %v", rec.Edges)
	}
	if rec := e.rayRecord(rs[1].Ray); strings.Join(rec.Edges, ">") != "e1>e2>e4" {
		t.Fatalf("the rest with the else cable: %v", rec.Edges)
	}

	// While it has one cable only, every request takes it (nothing breaks while editing).
	e.route([]config.Node{{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-Tenant": "acme"}}, {ID: "m", Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api"}, e.up("a", "A")},
		[]config.Edge{cable("e1", "router", "h"), cable("e2", "h", "m"), {ID: "e4", From: "m", To: "a", Branch: config.BranchElse}})
	for _, p := range []string{"/api/x", "/shop"} {
		if r := e.send(req{Path: p}); r.Status != 200 || r.From != "A" {
			t.Fatalf("one cable (else) only: %s got %d from %q", p, r.Status, r.From)
		}
	}
}

func TestShadowCopyFurtherAlong(t *testing.T) {
	e := newEdge(t)
	// router → Cache → Shadow copy: copy → C, then on → A
	e.route([]config.Node{
		{ID: "c", Kind: config.NodeCache, CacheTTLS: 1},
		{ID: "cp", Kind: config.NodeMirror, SampleRatePct: 100},
		e.up("a", "A"), e.up("c3", "C"),
	}, []config.Edge{cable("e1", "router", "c"), cable("e2", "c", "cp"), {ID: "e3", From: "cp", To: "c3", Branch: config.BranchCopy}, cable("e4", "cp", "a")})

	rs := e.many(100, 10, func(i int) req { return req{Path: fmt.Sprintf("/item/%d", i), Method: "POST", Body: fmt.Sprintf(`{"n":%d}`, i)} })
	time.Sleep(300 * time.Millisecond) // copies go in the background
	for _, r := range rs {
		got := e.hits(r.ID)
		var toA, toC int
		for _, g := range got {
			switch g.Backend {
			case "A":
				toA++
			case "C":
				toC++
				if g.Header.Get("Ayana-Mirror") != "1" {
					t.Fatal("a copy is marked Ayana-Mirror")
				}
			}
		}
		if r.Status != 200 || r.From != "A" || toA != 1 || toC != 1 {
			t.Fatalf("each request goes on to A once and is copied to C once: %d from %q, A %d, C %d", r.Status, r.From, toA, toC)
		}
	}
	if rec := e.rayRecord(rs[0].Ray); strings.Join(rec.Edges, ">") != "e1>e2>e3>e4" {
		t.Fatalf("both cables are recorded: %v", rec.Edges)
	}

	// With only the copy cable, requests have nowhere to go on: they stop with 502.
	e.route([]config.Node{{ID: "cp", Kind: config.NodeMirror, SampleRatePct: 100}, {ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X": "1"}}, e.up("c3", "C")},
		[]config.Edge{cable("e1", "router", "h"), cable("e2", "h", "cp"), {ID: "e3", From: "cp", To: "c3", Branch: config.BranchCopy}})
	if r := e.send(req{}); r.Status != 502 {
		t.Fatalf("a copy with no way on: %d, want 502", r.Status)
	}
}

func TestBranchesAreValidated(t *testing.T) {
	e := newEdge(t)
	a, b := e.up("a", "A"), e.up("b", "B")
	bad := []struct {
		why   string
		nodes []config.Node
		edges []config.Edge
	}{
		{"an else cable on a match straight off the site",
			[]config.Node{{ID: "m", Kind: config.NodeMatch, Header: "X", Value: "1"}, a, b},
			[]config.Edge{cable("e1", "router", "m"), {ID: "e2", From: "m", To: "a", Branch: config.BranchElse}, cable("e3", "router", "b")}},
		{"a second cable on a copy straight off the site",
			[]config.Node{{ID: "cp", Kind: config.NodeMirror, SampleRatePct: 10}, a, b},
			[]config.Edge{cable("e1", "router", "cp"), cable("e2", "cp", "a"), cable("e3", "cp", "b")}},
		{"a copy cable to a step, not a service",
			[]config.Node{{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X": "1"}}, {ID: "cp", Kind: config.NodeMirror, SampleRatePct: 10}, {ID: "h2", Kind: config.NodeHeaders, SetRequest: map[string]string{"Y": "1"}}, a},
			[]config.Edge{cable("e1", "router", "h"), cable("e2", "h", "cp"), {ID: "e3", From: "cp", To: "h2", Branch: config.BranchCopy}, cable("e4", "cp", "a"), cable("e5", "h2", "a")}},
		{"two plain cables on a match further along",
			[]config.Node{{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X": "1"}}, {ID: "m", Kind: config.NodeMatch, Header: "X", Value: "1"}, a, b},
			[]config.Edge{cable("e1", "router", "h"), cable("e2", "h", "m"), cable("e3", "m", "a"), cable("e4", "m", "b")}},
		{"a copy branch on a step that isn't a copy",
			[]config.Node{{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X": "1"}}, a},
			[]config.Edge{cable("e1", "router", "h"), {ID: "e2", From: "h", To: "a", Branch: config.BranchCopy}}},
	}
	for _, c := range bad {
		if code, raw := e.tryRoute(c.nodes, c.edges); code != 422 {
			t.Errorf("%s should be refused, got %d %s", c.why, code, raw)
		}
	}
}

/* ---------------- the body rewrite, in detail ---------------- */

func TestBodyRewriteDetails(t *testing.T) {
	e := newEdge(t)
	route := func(maxKB int, rules ...config.BodyRule) {
		e.route([]config.Node{{ID: "br", Kind: config.NodeBodyRewrite, BodyMaxKB: maxKB, BodyRules: rules}, e.up("a", "A")},
			[]config.Edge{cable("e1", "router", "br"), cable("e2", "br", "a")})
	}
	get := func(q url.Values, h ...string) res {
		hd := map[string]string{}
		for i := 0; i+1 < len(h); i += 2 {
			hd[h[i]] = h[i+1]
		}
		return e.send(req{Path: text(q), Header: hd})
	}
	body := func(s string) url.Values { return url.Values{"body": {s}} }

	route(0, config.BodyRule{Find: "a", Replace: "b"}, config.BodyRule{Find: "b", Replace: "c"})
	if r := get(body("a")); r.Body != "c" {
		t.Fatalf("rules run in order (a → b → c): %q", r.Body)
	}
	route(0, config.BodyRule{Find: "a", Replace: "$1 x"})
	if r := get(body("a")); r.Body != "$1 x" {
		t.Fatalf("a plain rule's replacement is plain text: %q", r.Body)
	}
	route(0, config.BodyRule{Find: `v=(?P<n>\d)`, Replace: "version ${n}", Regex: true}, config.BodyRule{Find: "a.b", Replace: "X"})
	if r := get(body("v=2 a.b a+b")); r.Body != "version 2 X a+b" {
		t.Fatalf("a named group, and plain text with regex characters: %q", r.Body)
	}

	route(1, config.BodyRule{Find: "/assets/", Replace: "/home/assets/"})
	big := strings.Repeat("/assets/ ", 500) // 4.5 KB, over the 1 KB limit
	if r := get(url.Values{"body": {"/assets/ "}, "repeat": {"500"}}); r.Body != big {
		t.Fatal("over the limit, with a length: passes unchanged and whole")
	}
	if r := get(url.Values{"body": {"/assets/ "}, "repeat": {"500"}, "stream": {"1"}}); r.Body != big {
		t.Fatalf("over the limit, streamed: passes unchanged and whole, got %d bytes", len(r.Body))
	}
	if r := get(url.Values{"body": {`<img src="/assets/x.png">`}, "ct": {"text/html"}, "enc": {"gzip"}}); r.Body != `<img src="/home/assets/x.png">` || r.Header.Get("Content-Encoding") != "" {
		t.Fatalf("gzip is unpacked, rewritten, sent plain: %q (encoding %q)", r.Body, r.Header.Get("Content-Encoding"))
	}
	if r := get(url.Values{"body": {"x"}, "ct": {"text/html"}, "enc": {"br"}}); r.Body != "\x1b\x00opaque" || r.Header.Get("Content-Encoding") != "br" {
		t.Fatal("brotli can't be read: it passes exactly as it came")
	}
	if r := get(url.Values{"body": {"/assets/"}, "status": {"201"}}); r.Status != 201 || r.Body != "/home/assets/" {
		t.Fatalf("the status is kept: %d %q", r.Status, r.Body)
	}
	if r := e.send(req{Method: "HEAD", Path: text(body("/assets/"))}); r.Status != 200 || r.Body != "" {
		t.Fatalf("HEAD: %d with %d bytes", r.Status, len(r.Body))
	}
	// A browser with a copy from before the step asks "has it changed?": it gets the rewritten page.
	r := get(url.Values{"body": {"/assets/"}, "etag": {"1"}}, "If-None-Match", `"v1"`, "If-Modified-Since", "Mon, 01 Jun 2026 00:00:00 GMT")
	if r.Status != 200 || r.Body != "/home/assets/" || r.Header.Get("ETag") != "" || r.Header.Get("Last-Modified") != "" {
		t.Fatalf("an old copy is not kept: %d %q, ETag %q, Last-Modified %q", r.Status, r.Body, r.Header.Get("ETag"), r.Header.Get("Last-Modified"))
	}
	if n := strconv.Itoa(len(r.Body)); r.Header.Get("Content-Length") != "" && r.Header.Get("Content-Length") != n {
		t.Fatalf("Content-Length %q for %s bytes", r.Header.Get("Content-Length"), n)
	}
}

/* ---------------- changes, time, the request log, secrets ---------------- */

// A request already on its way when a change takes its service out of the route still gets
// there: the change never fails requests in flight.
func TestChangeKeepsRequestsInFlight(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "f", Kind: config.NodeChaos, LatencyMs: 400}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "f"), cable("e2", "f", "a")})
	var got atomic.Value
	done := make(chan struct{})
	go func() { got.Store(e.send(req{})); close(done) }()
	time.Sleep(120 * time.Millisecond) // the request waits in the fault's delay
	e.route([]config.Node{e.up("b", "B")}, []config.Edge{cable("e1", "router", "b")})
	<-done
	if r := got.Load().(res); r.Status != 200 || r.From != "A" {
		t.Fatalf("the request on its way got %d from %q, want 200 from A", r.Status, r.From)
	}
	if r := e.send(req{}); r.From != "B" {
		t.Fatalf("new requests go to %q, want B", r.From)
	}
}

// A window that ends before it starts runs overnight; checked around the clock as it is now.
func TestTimeWindowOvernight(t *testing.T) {
	jkt, _ := time.LoadLocation("Asia/Jakarta")
	now := time.Now().In(jkt)
	hm := func(d time.Duration) string { return now.Add(d).Format("15:04") }
	// From an hour ago until two hours ago: all day but one hour, so now is in.
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: hm(-time.Hour), TimeTo: hm(-2 * time.Hour), TZ: "Asia/Jakarta"}, []matchCase{{req{}, "B"}})
	// From in an hour until an hour ago: now is out.
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: hm(time.Hour), TimeTo: hm(-time.Hour), TZ: "Asia/Jakarta"}, []matchCase{{req{}, "A"}})
}

// The dashboard's test request, the request log, the log of one cable and the hour of history.
func TestTraceAndRequestLog(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{e.up("a", "A")}, []config.Edge{cable("e1", "router", "a")})
	var tr struct {
		Status int      `json:"status"`
		Body   string   `json:"body"`
		Ray    string   `json:"ray_id"`
		Edges  []string `json:"edges"`
	}
	e.apiJSON("POST", "/v1/domains/"+e.site.ID+"/trace", map[string]any{"method": "GET", "path": "/cart", "headers": map[string]string{"X-Dev-Route": "budi"}}, 200, &tr)
	if tr.Status != 200 || !strings.Contains(tr.Body, `"from":"A"`) || tr.Ray == "" || strings.Join(tr.Edges, ",") != "e1" {
		t.Fatalf("test request: %+v", tr)
	}
	if rec := e.rayRecord(tr.Ray); strings.Join(rec.Edges, ",") != "e1" || rec.Upstream != "svc-A" {
		t.Fatalf("the same request by its ray: %+v", rec)
	}
	_, raw := e.apiCall("GET", "/v1/domains/"+e.site.ID+"/edges/e1/requests", nil)
	if !strings.Contains(string(raw), tr.Ray) {
		t.Fatal("the request is listed on its cable")
	}
	if code, _ := e.apiCall("POST", "/v1/domains/nope/trace", map[string]any{"path": "/"}); code != 404 {
		t.Fatalf("a test of an unknown site: %d", code)
	}
	var h struct {
		Minutes []int64 `json:"minutes"`
	}
	e.apiJSON("GET", "/v1/history/traffic", nil, 200, &h)
	if len(h.Minutes) != 60 {
		t.Fatalf("the hour of history has %d minutes", len(h.Minutes))
	}
}

// A login step's password is stored as a bcrypt hash only; saving the site again without it
// keeps the hash.
func TestLoginPasswordAtRest(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "in", Kind: config.NodeLogin, LoginUser: "ops", LoginPassword: "open-sesame-42"}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "in"), cable("e2", "in", "a")})
	stored, err := e.store.GetDomain(context.Background(), e.site.ID)
	if err != nil {
		t.Fatal(err)
	}
	var hash string
	for _, n := range stored.Routes.Nodes {
		if n.ID == "in" {
			hash = n.LoginHash
			if n.LoginPassword != "" {
				t.Fatal("the password itself must not be stored")
			}
		}
	}
	if !strings.HasPrefix(hash, "$2a$") {
		t.Fatalf("stored as %q, want a bcrypt hash", hash)
	}
	// Saved again as the dashboard has it: no password, no hash.
	e.route(e.site.Routes.Nodes[1:], e.site.Routes.Edges)
	again, _ := e.store.GetDomain(context.Background(), e.site.ID)
	for _, n := range again.Routes.Nodes {
		if n.ID == "in" && n.LoginHash != hash {
			t.Fatal("saving again without the password must keep the hash")
		}
	}
}
