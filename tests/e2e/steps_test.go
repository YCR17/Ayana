package e2e

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ayana/pkg/config"
)

/*
  Every route step, with traffic: many requests, many at once, with bodies where it matters,
  checked on three sides: what the visitor got, what the backend received, and what the edge
  recorded about the request.
*/

/* ---------------- matches ---------------- */

type matchCase struct {
	req  req
	want string // backend that must answer
}

// checkMatch puts m in front of B (everyone else to A), sends every case 40 times, 16 at a time,
// and checks each request landed where the rule says, once, and that the edge recorded the
// same backend and the match's cable.
func checkMatch(t *testing.T, m config.Node, cases []matchCase) {
	e := newEdge(t)
	m.ID = "m"
	e.route([]config.Node{m, e.up("a", "A"), e.up("b", "B")}, []config.Edge{cable("e1", "router", "m"), cable("e2", "m", "b"), cable("e3", "router", "a")})
	const each = 40
	rs := e.many(len(cases)*each, 16, func(i int) req { return cases[i%len(cases)].req })
	wrong := 0
	for i, r := range rs {
		want := cases[i%len(cases)].want
		if r.Status != 200 || r.From != want || len(r.Got) != 1 || r.Got[0].Backend != want {
			if wrong == 0 {
				t.Errorf("case %d: got %d from %q (%d backend calls), want %s", i%len(cases), r.Status, r.From, len(r.Got), want)
			}
			wrong++
		}
	}
	if wrong > 0 {
		t.Fatalf("%d of %d requests went to the wrong place", wrong, len(rs))
	}
	checked := 0
	for i, r := range rs {
		if cases[i%len(cases)].want != "B" || checked == 20 {
			continue
		}
		rec := e.rayRecord(r.Ray)
		if rec.Upstream != "svc-B" || len(rec.Edges) == 0 || rec.Edges[0] != "e1" {
			t.Fatalf("edge record for a matched request: upstream %q, cables %v", rec.Upstream, rec.Edges)
		}
		checked++
	}
}

func TestMatchPath(t *testing.T) {
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api, /v2*"}, []matchCase{
		{req{Path: "/api"}, "B"},
		{req{Path: "/api/orders/7?x=1"}, "B"},
		{req{Path: "/v2beta/x"}, "B"},
		{req{Path: "/apis"}, "A"}, // a whole segment only
		{req{Path: "/shop"}, "A"},
	})
}

func TestMatchHeader(t *testing.T) {
	checkMatch(t, config.Node{Kind: config.NodeMatch, Header: "X-Dev-Route", Value: "budi"}, []matchCase{
		{req{Header: map[string]string{"X-Dev-Route": "budi"}}, "B"},
		{req{Header: map[string]string{"Cookie": "a=1; X-Dev-Route=budi"}}, "B"},
		{req{Header: map[string]string{"X-Dev-Route": "ani"}}, "A"},
		{req{}, "A"},
	})
}

func TestMatchMethod(t *testing.T) {
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchMethod, Value: "POST,PUT,DELETE"}, []matchCase{
		{req{Method: "POST", Body: `{"order":1}`}, "B"},
		{req{Method: "PUT", Body: `{"order":2}`}, "B"},
		{req{Method: "DELETE"}, "B"},
		{req{Method: "GET"}, "A"},
		{req{Method: "HEAD"}, "A"},
	})
}

func TestMatchQuery(t *testing.T) {
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchQuery, Header: "preview"}, []matchCase{
		{req{Path: "/p?preview"}, "B"},
		{req{Path: "/p?a=1&preview=yes"}, "B"},
		{req{Path: "/p?previewx=1"}, "A"},
		{req{Path: "/p"}, "A"},
	})
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchQuery, Header: "plan", Value: "beta"}, []matchCase{
		{req{Path: "/?plan=beta"}, "B"},
		{req{Path: "/?plan=free"}, "A"},
	})
}

func TestMatchVisitorAddress(t *testing.T) {
	// Behind a trusted proxy (127.0.0.1, like cloudflared) the visitor is in X-Forwarded-For.
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchIP, Value: "10.0.0.0/8, 203.0.113.7"}, []matchCase{
		{req{Header: xff("10.20.30.40")}, "B"},
		{req{Header: xff("203.0.113.7")}, "B"},
		{req{Header: xff("203.0.113.8")}, "A"},
		{req{Header: xff("11.0.0.1")}, "A"},
	})
}

// The test visitor connects from 127.0.0.1, a trusted proxy: with a forwarded address it is a
// tunnel, without one it is this machine.
func TestMatchOrigin(t *testing.T) {
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchOrigin, Value: "tunnel"}, []matchCase{
		{req{Header: xff("203.0.113.5")}, "B"},
		{req{Header: map[string]string{"CF-Connecting-IP": "203.0.113.6"}}, "B"},
		{req{}, "A"},
	})
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchOrigin, Value: "local"}, []matchCase{
		{req{}, "B"},
		{req{Header: xff("203.0.113.5")}, "A"},
	})
	// A tunnel that must connect from its own address: the forwarded headers alone are not enough.
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchOrigin, Value: "tunnel", TunnelFrom: []string{"127.0.0.0/8"}}, []matchCase{
		{req{Header: xff("203.0.113.5")}, "B"},
		{req{}, "A"},
	})
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchOrigin, Value: "tunnel", TunnelFrom: []string{"10.0.1.0/24"}}, []matchCase{
		{req{Header: xff("203.0.113.5")}, "A"},
		{req{}, "A"},
	})
	// By the connection's own address: this machine, whatever the headers say.
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchOrigin, Value: "address", ConnFrom: []string{"127.0.0.0/8"}}, []matchCase{
		{req{}, "B"},
		{req{Header: xff("203.0.113.5")}, "B"},
	})
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchOrigin, Value: "address", ConnFrom: []string{"10.0.1.0/24"}}, []matchCase{
		{req{}, "A"},
		{req{Header: xff("203.0.113.5")}, "A"},
	})
}

func TestMatchCountry(t *testing.T) {
	cf := func(c string) map[string]string {
		h := map[string]string{"CF-Connecting-IP": "198.51.100.1"}
		if c != "" {
			h["CF-IPCountry"] = c
		}
		return h
	}
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchCountry, Value: "ID,MY"}, []matchCase{
		{req{Header: cf("ID")}, "B"},
		{req{Header: cf("my")}, "B"},
		{req{Header: cf("SG")}, "A"},
		{req{Header: cf("")}, "A"},
	})
}

func TestMatchTimeOfDay(t *testing.T) {
	jkt, _ := time.LoadLocation("Asia/Jakarta")
	now := time.Now().In(jkt)
	hm := func(d time.Duration) string { return now.Add(d).Format("15:04") }
	// A window around now, today: in. A window later today, or now on another day: out.
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: hm(-time.Hour), TimeTo: hm(time.Hour), TZ: "Asia/Jakarta", Days: []int{int(now.Weekday())}}, []matchCase{{req{}, "B"}})
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: hm(time.Hour), TimeTo: hm(2 * time.Hour), TZ: "Asia/Jakarta"}, []matchCase{{req{}, "A"}})
	checkMatch(t, config.Node{Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: "00:00", TimeTo: "23:59", TZ: "Asia/Jakarta", Days: []int{int(now.Weekday()+1) % 7}}, []matchCase{{req{}, "A"}})
}

/* ---------------- changing the request ---------------- */

func TestRewritePath(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "rw", Kind: config.NodeRewrite, StripPrefix: "/api", AddPrefix: "/v1"}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "rw"), cable("e2", "rw", "a")})
	paths := []string{"/api/users/%d", "/api", "/apix/%d"}
	want := func(p string) string {
		switch {
		case p == "/api":
			return "/v1/"
		case strings.HasPrefix(p, "/api/"):
			return "/v1" + p[4:]
		default:
			return "/v1" + p
		}
	}
	type sent struct{ path, query, body string }
	var work [300]sent
	rs := e.many(300, 25, func(i int) req {
		p := paths[i%3]
		if strings.Contains(p, "%d") {
			p = fmt.Sprintf(p, i)
		}
		s := sent{path: p, query: fmt.Sprintf("n=%d&s=%%20x", i)}
		if i%2 == 1 {
			s.body = fmt.Sprintf(`{"i":%d,"pad":%q}`, i, strings.Repeat("x", i*10))
		}
		work[i] = s
		m := "GET"
		if s.body != "" {
			m = "POST"
		}
		return req{Method: m, Path: s.path + "?" + s.query, Body: s.body}
	})
	for i, r := range rs {
		w := work[i]
		if r.Status != 200 || len(r.Got) != 1 {
			t.Fatalf("%s: %d with %d backend calls", w.path, r.Status, len(r.Got))
		}
		g := r.Got[0]
		if g.Path != want(w.path) || g.Query != w.query || (w.body != "" && g.BodySum != sum([]byte(w.body))) {
			t.Fatalf("sent %s?%s, backend got %s?%s (body same: %v)", w.path, w.query, g.Path, g.Query, g.BodySum == sum([]byte(w.body)))
		}
	}
}

func TestHeaders(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{
		{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-Tenant": "acme"}, RemoveRequest: []string{"X-Debug"},
			SetResponse: map[string]string{"X-Frame-Options": "DENY"}, RemoveResponse: []string{"Server"}},
		e.up("a", "A"),
	}, []config.Edge{cable("e1", "router", "h"), cable("e2", "h", "a")})
	rs := e.many(300, 25, func(i int) req {
		r := req{Header: map[string]string{"X-Debug": "on", "X-Tenant": "spoofed"}}
		if i%3 == 0 {
			r.Method, r.Body = "POST", "x"
		}
		return r
	})
	for _, r := range rs {
		if r.Status != 200 || len(r.Got) != 1 {
			t.Fatalf("%d with %d backend calls", r.Status, len(r.Got))
		}
		if g := r.Got[0].Header; g.Get("X-Tenant") != "acme" || g.Get("X-Debug") != "" {
			t.Fatalf("backend got X-Tenant %q, X-Debug %q", g.Get("X-Tenant"), g.Get("X-Debug"))
		}
		if r.Header.Get("X-Frame-Options") != "DENY" || r.Header.Get("Server") != "" {
			t.Fatalf("visitor got X-Frame-Options %q, Server %q", r.Header.Get("X-Frame-Options"), r.Header.Get("Server"))
		}
	}
	// Headers the edge relies on can't be changed.
	if code, _ := e.tryRoute([]config.Node{{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-Forwarded-For": "1.2.3.4"}}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "h"), cable("e2", "h", "a")}); code != 422 {
		t.Fatalf("setting X-Forwarded-For should be refused, got %d", code)
	}
}

// The body rewrite, under traffic and behind a retry: HTML and a gzip page rewritten, an image
// untouched, a redirect and its cookie moved, the service asked for a whole answer, and the
// edge counting the replacements.
func TestBodyRewrite(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{
		{ID: "br", Kind: config.NodeBodyRewrite, LocationFrom: "/app", LocationTo: "/home/app", BodyRules: []config.BodyRule{
			{Find: `"/assets/`, Replace: `"/home/assets/`},
			{Find: `https?://internal(:\d+)?`, Replace: "https://public.example", Regex: true},
		}},
		{ID: "r", Kind: config.NodeRetry, Retries: 1, TimeoutMs: 2000},
		e.up("a", "A"),
	}, []config.Edge{cable("e1", "router", "br"), cable("e2", "br", "r"), cable("e3", "r", "a")})

	want := strings.NewReplacer(`"/assets/`, `"/home/assets/`, "http://internal:8080", "https://public.example").Replace(pageHTML)
	kinds := []string{"page", "gz", "img", "json", "login"}
	rs := e.many(500, 25, func(i int) req {
		k := kinds[i%len(kinds)]
		r := req{Path: fmt.Sprintf("/%s/%d", k, i), Header: map[string]string{"Accept-Encoding": "gzip, br", "Range": "bytes=0-5"}}
		switch k {
		case "json":
			r.Path = fmt.Sprintf("/data/%d", i)
		case "login":
			r.Path = "/login"
		}
		if i%10 == 0 {
			r.Header["X-Fail-Attempts"] = "1" // the first try fails: the retry's answer is the one rewritten
		}
		return r
	})
	for i, r := range rs {
		k := kinds[i%len(kinds)]
		for _, g := range r.Got {
			if strings.Contains(g.Header.Get("Accept-Encoding"), "br") || g.Header.Get("Range") != "" {
				t.Fatalf("%s: the service was asked with Accept-Encoding %q, Range %q", k, g.Header.Get("Accept-Encoding"), g.Header.Get("Range"))
			}
		}
		switch k {
		case "page", "gz":
			if r.Status != 200 || r.Body != want || r.Header.Get("Content-Encoding") != "" || r.Header.Get("ETag") != "" {
				t.Fatalf("%s: %d encoding %q etag %q body %q", k, r.Status, r.Header.Get("Content-Encoding"), r.Header.Get("ETag"), r.Body)
			}
		case "img":
			if r.Body != pageHTML {
				t.Fatal("an image must pass unchanged")
			}
		case "json":
			if r.Status != 200 || !strings.Contains(r.Body, `"from":"A"`) {
				t.Fatalf("json: %d %q", r.Status, r.Body)
			}
		case "login":
			if r.Status != 302 || r.Header.Get("Location") != "/home/app/dashboard" || !strings.Contains(r.Header.Get("Set-Cookie"), "Path=/home/app") {
				t.Fatalf("redirect: %d to %q, cookie %q", r.Status, r.Header.Get("Location"), r.Header.Get("Set-Cookie"))
			}
		}
	}
	if rec := e.rayRecord(rs[0].Ray); rec.Rewrites != 3 {
		t.Fatalf("a page has 3 replacements (the css and js links, the internal host), the edge logged %d", rec.Rewrites)
	}

	// The dashboard's test request reports the count too.
	var tr struct {
		Status   int `json:"status"`
		Rewrites int `json:"rewrites"`
	}
	e.apiJSON("POST", "/v1/domains/"+e.site.ID+"/trace", map[string]any{"method": "GET", "path": "/page/x"}, 200, &tr)
	if tr.Status != 200 || tr.Rewrites != 3 {
		t.Fatalf("test request: %d with %d rewrites", tr.Status, tr.Rewrites)
	}

	// Rules that can't run are refused when saving.
	for _, bad := range []config.Node{
		{ID: "br", Kind: config.NodeBodyRewrite},
		{ID: "br", Kind: config.NodeBodyRewrite, BodyRules: []config.BodyRule{{Find: `(?<=x)y`, Regex: true}}}, // lookbehind: not RE2
		{ID: "br", Kind: config.NodeBodyRewrite, BodyRules: []config.BodyRule{{Find: `(unclosed`, Regex: true}}},
		{ID: "br", Kind: config.NodeBodyRewrite, BodyRules: []config.BodyRule{{Find: ""}}},
		{ID: "br", Kind: config.NodeBodyRewrite, BodyRules: []config.BodyRule{{Find: "a"}}, BodyMaxKB: 999999},
		{ID: "br", Kind: config.NodeBodyRewrite, LocationFrom: "/app"},
	} {
		if code, raw := e.tryRoute([]config.Node{bad, e.up("a", "A")}, []config.Edge{cable("e1", "router", "br"), cable("e2", "br", "a")}); code != 422 {
			t.Errorf("%+v should be refused, got %d %s", bad, code, raw)
		}
	}
}

/* ---------------- staying up ---------------- */

func TestFailoverWhenMainGoesDown(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "f", Kind: config.NodeFailover}, e.up("a", "A"), e.up("b", "B")}, []config.Edge{cable("e1", "router", "f"), cable("e2", "f", "a"), cable("e3", "f", "b")})

	// Killed in the middle of traffic.
	var killed atomic.Bool
	before := e.many(300, 10, func(i int) req {
		if i == 200 && killed.CompareAndSwap(false, true) {
			e.be["A"].stop()
		}
		return req{Path: fmt.Sprintf("/f/%d", i)}
	})
	down := e.many(150, 10, func(i int) req { return req{Path: fmt.Sprintf("/down/%d", i)} })
	if bad := count(append(before, down...), func(r res) bool { return r.Status != 200 }); bad > 0 {
		t.Fatalf("%d of 450 visitors saw an error while the main service went down", bad)
	}
	if n := count(before[:190], from("A")); n < 185 {
		t.Fatalf("before the crash only %d/190 went to the main service", n)
	}
	if n := count(down, from("B")); n != 150 {
		t.Fatalf("while the main is down the backup answered %d/150", n)
	}

	// Back up: the health check (every 2 s) sees it, and traffic returns to it.
	e.be["A"].start(t)
	deadline := time.Now().Add(8 * time.Second)
	for e.send(req{}).From != "A" && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
	after := e.many(150, 10, func(i int) req { return req{Path: fmt.Sprintf("/back/%d", i)} })
	if n := count(after, from("A")); n != 150 {
		t.Fatalf("after the main came back it answered %d/150", n)
	}
}

func TestFailoverKeepsTheBody(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "f", Kind: config.NodeFailover}, e.up("a", "A"), e.up("b", "B")}, []config.Edge{cable("e1", "router", "f"), cable("e2", "f", "a"), cable("e3", "f", "b")})
	bodies := make([]string, 200)
	for i := range bodies {
		bodies[i] = fmt.Sprintf(`{"order":%d,"items":%q}`, i, strings.Repeat("y", i*20))
	}
	// The main answers 502 to the first try of each: the backup must get the same body.
	rs := e.many(200, 20, func(i int) req {
		return req{Method: "POST", Body: bodies[i], Header: map[string]string{"X-Fail-Attempts": "1"}}
	})
	for i, r := range rs {
		if r.Status != 200 || r.From != "B" || len(r.Got) != 2 {
			t.Fatalf("POST %d: %d from %q after %d backend calls", i, r.Status, r.From, len(r.Got))
		}
		for _, g := range r.Got {
			if g.BodySum != sum([]byte(bodies[i])) {
				t.Fatalf("POST %d: %s got a different body", i, g.Backend)
			}
		}
	}
	if rec := e.rayRecord(rs[0].Ray); strings.Join(rec.Edges, ">") != "e1>e2>e3" {
		t.Fatalf("the edge should record both cables tried, got %v", rec.Edges)
	}
}

func balance(e *edge, mode string) {
	e.route(
		[]config.Node{{ID: "lb", Kind: config.NodeBalance, Balance: mode}, e.up("a", "A"), e.up("b", "B"), e.up("c", "C")},
		[]config.Edge{cable("e1", "router", "lb"), cable("e2", "lb", "a"), cable("e3", "lb", "b"), cable("e4", "lb", "c")},
	)
}

func TestBalanceInTurn(t *testing.T) {
	e := newEdge(t)
	balance(e, config.BalanceRoundRobin)
	rs := e.many(900, 1, func(int) req { return req{} })
	if a, b, c := count(rs, from("A")), count(rs, from("B")), count(rs, from("C")); a != 300 || b != 300 || c != 300 {
		t.Fatalf("one at a time, in turn: A %d, B %d, C %d; want 300 each", a, b, c)
	}
	rs = e.many(1500, 30, func(int) req { return req{} })
	for _, n := range []string{"A", "B", "C"} {
		if p := count(rs, from(n)) * 100 / 1500; p < 30 || p > 37 {
			t.Fatalf("30 at a time, %s got %d%%", n, p)
		}
	}
	if bad := count(rs, func(r res) bool { return r.Status != 200 }); bad > 0 {
		t.Fatalf("%d errors", bad)
	}
}

func TestBalanceLeastBusy(t *testing.T) {
	e := newEdge(t)
	balance(e, config.BalanceLeastConn)
	e.be["A"].setDelay(300 * time.Millisecond)
	rs := e.many(200, 10, func(int) req { return req{} })
	if a := count(rs, from("A")); a >= 40 {
		t.Fatalf("the slow service got %d/200; least busy should send most elsewhere", a)
	}
	if bad := count(rs, func(r res) bool { return r.Status != 200 }); bad > 0 {
		t.Fatalf("%d errors", bad)
	}
}

func TestBalanceSticky(t *testing.T) {
	e := newEdge(t)
	balance(e, config.BalanceSticky)
	ip := func(i int) string { return fmt.Sprintf("198.51.100.%d", i%60+1) }
	rs := e.many(600, 20, func(i int) req { return req{Header: xff(ip(i))} })
	seen := map[string]string{}
	used := map[string]bool{}
	for i, r := range rs {
		if prev, ok := seen[ip(i)]; ok && prev != r.From {
			t.Fatalf("visitor %s moved from %s to %s", ip(i), prev, r.From)
		}
		seen[ip(i)] = r.From
		used[r.From] = true
	}
	if len(used) != 3 {
		t.Fatalf("60 visitors should spread over all 3 services, used %v", used)
	}
}

func TestBalanceRandom(t *testing.T) {
	e := newEdge(t)
	balance(e, config.BalanceRandom)
	rs := e.many(1200, 30, func(int) req { return req{} })
	for _, n := range []string{"A", "B", "C"} {
		if p := count(rs, from(n)) * 100 / 1200; p < 25 || p > 42 {
			t.Fatalf("random: %s got %d%%", n, p)
		}
	}
}

func TestBalanceServiceGoesDown(t *testing.T) {
	e := newEdge(t)
	balance(e, config.BalanceRoundRobin)
	var killed atomic.Bool
	rs := e.many(600, 10, func(i int) req {
		if i == 200 && killed.CompareAndSwap(false, true) {
			e.be["B"].stop()
		}
		return req{}
	})
	if bad := count(rs, func(r res) bool { return r.Status != 200 }); bad > 0 {
		t.Fatalf("%d of 600 visitors saw an error when a service died", bad)
	}
	if n := count(rs[250:], from("B")); n > 0 {
		t.Fatalf("the dead service still answered %d", n)
	}
}

func TestRetry(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "r", Kind: config.NodeRetry, Retries: 2, TimeoutMs: 2000}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "r"), cable("e2", "r", "a")})
	fail1 := map[string]string{"X-Fail-Attempts": "1"}

	rs := e.many(300, 20, func(int) req { return req{Header: fail1} })
	for _, r := range rs {
		if r.Status != 200 || len(r.Got) != 2 {
			t.Fatalf("a GET failing once should succeed on the second try: %d after %d tries", r.Status, len(r.Got))
		}
	}

	bodies := make([]string, 100)
	for i := range bodies {
		bodies[i] = fmt.Sprintf(`{"put":%d,"data":%q}`, i, strings.Repeat("z", i*30))
	}
	rs = e.many(100, 20, func(i int) req { return req{Method: "PUT", Body: bodies[i], Header: fail1} })
	for i, r := range rs {
		if r.Status != 200 || len(r.Got) != 2 || r.Got[0].BodySum != sum([]byte(bodies[i])) || r.Got[1].BodySum != sum([]byte(bodies[i])) {
			t.Fatalf("PUT %d: %d after %d tries, or a try lost its body", i, r.Status, len(r.Got))
		}
	}

	// A POST might be done twice: never repeated.
	rs = e.many(100, 20, func(i int) req { return req{Method: "POST", Body: fmt.Sprintf(`{"pay":%d}`, i), Header: fail1} })
	for _, r := range rs {
		if r.Status != 502 || len(r.Got) != 1 {
			t.Fatalf("a failing POST: %d after %d backend calls, want 502 after 1", r.Status, len(r.Got))
		}
	}

	// The time limit is per try.
	e.route([]config.Node{{ID: "r", Kind: config.NodeRetry, Retries: 1, TimeoutMs: 300}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "r"), cable("e2", "r", "a")})
	start := time.Now()
	rs = e.many(20, 10, func(int) req { return req{Path: "/slow?ms=1000"} })
	took := time.Since(start)
	for _, r := range rs {
		if r.Status != 504 || len(r.Got) != 2 {
			t.Fatalf("a slow service: %d after %d tries, want 504 after 2", r.Status, len(r.Got))
		}
	}
	if took > 2*time.Second {
		t.Fatalf("2 rounds of 10 requests with 2 tries of 300 ms took %v", took)
	}
}

/* ---------------- guarding a route ---------------- */

func TestRouteRateLimit(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "l", Kind: config.NodeLimit, LimitRPS: 10, LimitBurst: 10}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "l"), cable("e2", "l", "a")})
	one := e.many(50, 50, func(int) req { return req{Header: xff("198.51.100.77")} })
	passed := count(one, status(200))
	if passed < 10 || passed > 12 {
		t.Fatalf("50 at once from one visitor with a burst of 10: %d let through", passed)
	}
	for _, r := range one {
		if r.Status == 429 && len(r.Got) > 0 {
			t.Fatal("a refused request reached the backend")
		}
	}
	others := e.many(50, 50, func(i int) req { return req{Header: xff(fmt.Sprintf("198.51.101.%d", i+1))} })
	if n := count(others, status(200)); n != 50 {
		t.Fatalf("other visitors are not limited by one: %d/50", n)
	}
	time.Sleep(1100 * time.Millisecond)
	if n := count(e.many(5, 5, func(int) req { return req{Header: xff("198.51.100.77")} }), status(200)); n != 5 {
		t.Fatalf("a second later the same visitor got %d/5 through", n)
	}
	for _, r := range one {
		if r.Status == 429 {
			if rec := e.rayRecord(r.Ray); rec.Blocked != "rate_limit" {
				t.Fatalf("a 429 should be logged as rate_limit, got %q", rec.Blocked)
			}
			break
		}
	}
}

func TestRouteLogin(t *testing.T) {
	e := newEdge(t)
	login := []config.Edge{cable("e1", "router", "in"), cable("e2", "in", "a")}
	if code, _ := e.tryRoute([]config.Node{{ID: "in", Kind: config.NodeLogin, LoginUser: "ops"}, e.up("a", "A")}, login); code != 422 {
		t.Fatalf("a login without a password should be refused, got %d", code)
	}
	e.route([]config.Node{{ID: "in", Kind: config.NodeLogin, LoginUser: "ops", LoginPassword: "open-sesame-42"}, e.up("a", "A")}, login)

	basic := func(p string) map[string]string {
		return map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("ops:"+p))}
	}
	kind := func(i int) string { return []string{"none", "wrong", "right"}[i%3] }
	rs := e.many(300, 30, func(i int) req {
		switch kind(i) {
		case "wrong":
			return req{Header: basic("guess")}
		case "right":
			return req{Header: basic("open-sesame-42")}
		}
		return req{}
	})
	for i, r := range rs {
		if kind(i) == "right" {
			if r.Status != 200 || len(r.Got) != 1 || r.Got[0].Header.Get("Authorization") != "" {
				t.Fatalf("right password: %d, %d backend calls, backend saw %q", r.Status, len(r.Got), r.Got[0].Header.Get("Authorization"))
			}
		} else if r.Status != 401 || len(r.Got) != 0 || !strings.HasPrefix(r.Header.Get("WWW-Authenticate"), "Basic") {
			t.Fatalf("%s: %d with %d backend calls", kind(i), r.Status, len(r.Got))
		}
	}
	if rec := e.rayRecord(rs[0].Ray); rec.Blocked != "auth" {
		t.Fatalf("a refused request should be logged as auth, got %q", rec.Blocked)
	}

	// The password never leaves the edge, and saving the site again as the dashboard has it
	// (no password, no hash) keeps it.
	_, raw := e.apiCall("GET", "/v1/domains/"+e.site.ID, nil)
	if strings.Contains(string(raw), "open-sesame") || strings.Contains(string(raw), "$2a$") || !strings.Contains(string(raw), `"has_login":true`) {
		t.Fatalf("the API answer should say a password is set, without it or its hash: %s", raw)
	}
	var view config.Domain
	_ = json.Unmarshal(raw, &view)
	e.route(view.Routes.Nodes[1:], view.Routes.Edges)
	if r := e.send(req{Header: basic("open-sesame-42")}); r.Status != 200 {
		t.Fatalf("after saving again without the password, the right one gets %d", r.Status)
	}
}

func TestRouteCache(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "c", Kind: config.NodeCache, CacheTTLS: 2}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "c"), cable("e2", "c", "a")})
	if r := e.send(req{Path: "/catalog"}); r.Header.Get("Ayana-Cache") != "MISS" {
		t.Fatalf("first request: %q", r.Header.Get("Ayana-Cache"))
	}
	rs := e.many(300, 30, func(int) req { return req{Path: "/catalog"} })
	if calls, _ := e.be["A"].stats(); calls != 1 || count(rs, func(r res) bool { return r.Header.Get("Ayana-Cache") == "HIT" }) != 300 {
		t.Fatalf("301 identical GETs: %d backend calls, %d hits", calls, count(rs, func(r res) bool { return r.Header.Get("Ayana-Cache") == "HIT" }))
	}
	if rec := e.rayRecord(rs[0].Ray); rec.Cache != "HIT" {
		t.Fatalf("the edge should log HIT, got %q", rec.Cache)
	}
	e.many(20, 1, func(i int) req { return req{Path: fmt.Sprintf("/catalog?page=%d", i%4)} })
	if calls, _ := e.be["A"].stats(); calls != 5 {
		t.Fatalf("4 different pages: %d backend calls in all, want 5", calls)
	}
	time.Sleep(2300 * time.Millisecond)
	if r := e.send(req{Path: "/catalog"}); r.Header.Get("Ayana-Cache") != "MISS" {
		t.Fatalf("after the TTL: %q", r.Header.Get("Ayana-Cache"))
	}

	// Never shared: a visitor with a cookie, a POST.
	e.resetBackends()
	rs = e.many(200, 20, func(i int) req {
		if i%2 == 0 {
			return req{Path: "/me", Method: "POST", Body: "x"}
		}
		return req{Path: "/me", Header: map[string]string{"Cookie": fmt.Sprintf("session=%d", i)}}
	})
	if calls, _ := e.be["A"].stats(); calls != 200 || count(rs, func(r res) bool { return r.Header.Get("Ayana-Cache") == "HIT" }) > 0 {
		t.Fatalf("cookies and POSTs must not be cached: %d backend calls of 200", calls)
	}
}

func TestMaintenance(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "m", Kind: config.NodeMaintenance, MockBody: "Back at <22:00>", AllowIPs: []string{"10.0.0.0/8"}}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "m"), cable("e2", "m", "a")})
	office := func(i int) bool { return i%3 == 0 }
	rs := e.many(300, 30, func(i int) req {
		if office(i) {
			return req{Header: xff(fmt.Sprintf("10.1.1.%d", i%250))}
		}
		return req{Header: xff(fmt.Sprintf("198.51.100.%d", i%250))}
	})
	for i, r := range rs {
		if office(i) {
			if r.Status != 200 || len(r.Got) != 1 {
				t.Fatalf("office: %d with %d backend calls", r.Status, len(r.Got))
			}
		} else if r.Status != 503 || len(r.Got) != 0 || !strings.Contains(r.Body, "Back at &lt;22:00&gt;") || r.Header.Get("Retry-After") != "300" {
			t.Fatalf("public: %d with %d backend calls, body %q", r.Status, len(r.Got), r.Body)
		}
	}
	// With nothing after it, everyone sees the page.
	e.route([]config.Node{{ID: "m", Kind: config.NodeMaintenance}}, []config.Edge{cable("e1", "router", "m")})
	if r := e.send(req{Header: xff("10.1.1.1")}); r.Status != 503 || !strings.Contains(r.Body, "Back soon") {
		t.Fatalf("maintenance with no route after it: %d", r.Status)
	}
}

func TestWaitingRoom(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "w", Kind: config.NodeWaitroom, MaxActive: 5}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "w"), cable("e2", "w", "a")})
	e.be["A"].setDelay(400 * time.Millisecond)
	rs := e.many(60, 60, func(int) req { return req{} })
	_, peak := e.be["A"].stats()
	served, waited := count(rs, status(200)), count(rs, status(503))
	if peak > 5 || served < 5 || served+waited != 60 {
		t.Fatalf("at most 5 at once: backend peak %d, served %d, waited %d", peak, served, waited)
	}
	for _, r := range rs {
		if r.Status == 503 && (r.Header.Get("Refresh") != "10" || len(r.Got) != 0) {
			t.Fatalf("a waiting visitor: Refresh %q, %d backend calls", r.Header.Get("Refresh"), len(r.Got))
		}
	}
	e.be["A"].setDelay(0)
	if n := count(e.many(10, 5, func(int) req { return req{} }), status(200)); n != 10 {
		t.Fatalf("after the rush: %d/10 served", n)
	}
}

/* ---------------- the edge as a whole ---------------- */

// Changing the route while traffic flows never fails a request, not even one that is on its
// way to a service the change takes out.
func TestLiveChanges(t *testing.T) {
	e := newEdge(t)
	shapes := []func(){
		func() {
			e.route([]config.Node{{ID: "s", Kind: config.NodeSplitter}, e.up("a", "A"), e.up("b", "B")},
				[]config.Edge{cable("e1", "router", "s"), {ID: "e2", From: "s", To: "a", Weight: ptr(50)}, {ID: "e3", From: "s", To: "b", Weight: ptr(50)}})
		},
		func() { balance(e, config.BalanceRoundRobin) },
		func() {
			e.route([]config.Node{{ID: "rw", Kind: config.NodeRewrite, AddPrefix: "/v2"}, e.up("c", "C")}, []config.Edge{cable("e1", "router", "rw"), cable("e2", "rw", "c")})
		},
	}
	shapes[0]()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 1; i <= 15; i++ {
			shapes[i%3]()
			time.Sleep(60 * time.Millisecond)
		}
	}()
	rs := e.many(1500, 20, func(int) req { return req{Path: "/live"} })
	<-done
	if bad := count(rs, func(r res) bool { return r.Status != 200 }); bad > 0 {
		for _, r := range rs {
			if r.Status != 200 {
				t.Fatalf("%d of 1500 requests failed while the route changed; first: %d %s", bad, r.Status, r.Body)
			}
		}
	}
}

// The numbers the map shows are what went through: per cable, and per request.
func TestEdgeCounters(t *testing.T) {
	e := newEdge(t)
	e.route(
		[]config.Node{{ID: "m", Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api"}, {ID: "rw", Kind: config.NodeRewrite, StripPrefix: "/api"}, {ID: "lb", Kind: config.NodeBalance}, e.up("a", "A"), e.up("b", "B")},
		[]config.Edge{cable("k1", "router", "m"), cable("k2", "m", "rw"), cable("k3", "rw", "lb"), cable("k4", "lb", "a"), cable("k5", "lb", "b"), cable("k6", "router", "a")},
	)
	time.Sleep(time.Until(time.Now().Truncate(time.Second).Add(time.Second))) // start on a fresh second
	rs := e.many(1000, 10, func(int) req { return req{Path: "/api/x"} })
	time.Sleep(1100 * time.Millisecond) // the per-cable numbers count finished seconds
	var stats map[string]struct {
		RPS float64 `json:"rps"`
	}
	e.apiJSON("GET", "/v1/domains/"+e.site.ID+"/edges", nil, 200, &stats)
	n := func(k string) int { return int(stats[k].RPS*10 + 0.5) } // a 10-second average
	if n("k1") != len(rs) || n("k3") != len(rs) || n("k4")+n("k5") != len(rs) || n("k4") != n("k5") {
		t.Fatalf("sent %d; the edge counted k1 %d, k3 %d, k4 %d + k5 %d", len(rs), n("k1"), n("k3"), n("k4"), n("k5"))
	}
	var log []struct {
		Path  string   `json:"path"`
		Edges []string `json:"edges"`
	}
	e.apiJSON("GET", "/v1/domains/"+e.site.ID+"/requests?limit=50", nil, 200, &log)
	for _, l := range log {
		if p := strings.Join(l.Edges, ">"); p != "k1>k2>k3>k4" && p != "k1>k2>k3>k5" {
			t.Fatalf("the request log has %s for %s", p, l.Path)
		}
	}
}

// What the dashboard can send but must not be saved.
func TestValidationRefusesBadSteps(t *testing.T) {
	e := newEdge(t)
	a := e.up("a", "A")
	one := func(n config.Node) []config.Edge { return []config.Edge{cable("e1", "router", n.ID), cable("e2", n.ID, "a")} }
	bad := []config.Node{
		{ID: "x", Kind: config.NodeRewrite},
		{ID: "x", Kind: config.NodeMatch, MatchOn: config.MatchIP, Value: "10.0.0.0/99"},
		{ID: "x", Kind: config.NodeMatch, MatchOn: config.MatchSchedule, TimeFrom: "25:00", TimeTo: "06:00"},
		{ID: "x", Kind: config.NodeMatch, MatchOn: config.MatchCountry, Value: "Indonesia"},
		{ID: "x", Kind: config.NodeMatch, MatchOn: config.MatchMethod, Value: "FETCH"},
		{ID: "x", Kind: config.NodeLimit},
		{ID: "x", Kind: config.NodeRetry, Retries: 9},
		{ID: "x", Kind: config.NodeBalance, Balance: "fastest"},
		{ID: "x", Kind: config.NodeCache},
		{ID: "x", Kind: config.NodeWaitroom},
		{ID: "x", Kind: config.NodeLogin, LoginUser: "ops", LoginPassword: "short"},
		{ID: "x", Kind: config.NodeMaintenance, AllowIPs: []string{"not-an-ip"}},
	}
	for _, n := range bad {
		if code, raw := e.tryRoute([]config.Node{n, a}, one(n)); code != 422 {
			t.Errorf("%s %+v should be refused, got %d %s", n.Kind, n, code, raw)
		}
	}
}

func ptr(n int) *int { return &n }
