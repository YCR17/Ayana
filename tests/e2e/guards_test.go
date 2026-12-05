package e2e

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ayana/pkg/config"
)

/*
  Steps switched off (passing traffic on, or stopping it), steps in front of the router that
  every request passes, and the checks that used to belong to the whole site as steps: the
  firewall, countries, cleaning errors, a login with people, API keys, a rate limit counted by
  a header, a cache for some paths that merges identical requests. Last, a site saved the old
  way (its checks switched on) gets the same checks as steps.
*/

func off(n config.Node, state string) config.Node {
	n.State = state
	return n
}

func TestStepSwitchedOff(t *testing.T) {
	e := newEdge(t)
	hdr := config.Node{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-Tenant": "acme"}}
	line := []config.Edge{cable("e1", "router", "h"), cable("e2", "h", "a")}

	// Off, passing: the request goes on as if the step weren't there.
	e.route([]config.Node{off(hdr, config.StatePass), e.up("a", "A")}, line)
	r := e.send(req{Path: "/x"})
	if r.Status != 200 || r.From != "A" || len(r.Got) != 1 || r.Got[0].Header.Get("X-Tenant") != "" {
		t.Fatalf("passed by: %d from %q, header %q", r.Status, r.From, r.Got)
	}
	if rec := e.rayRecord(r.Ray); strings.Join(rec.Edges, ">") != "e1>e2" {
		t.Fatalf("its cables are still the way: %v", rec.Edges)
	}

	// Off, blocking: 503 there, nothing reaches the service.
	e.route([]config.Node{off(hdr, config.StateBlock), e.up("a", "A")}, line)
	r = e.send(req{Path: "/x"})
	if r.Status != 503 || len(r.Got) != 0 || !strings.Contains(r.Body, `"step_off"`) || !strings.Contains(r.Body, `"h"`) {
		t.Fatalf("blocked: %d %s, backend got %d", r.Status, r.Body, len(r.Got))
	}
	if rec := e.rayRecord(r.Ray); rec.Blocked != "off" {
		t.Fatalf("recorded as stopped by a switched-off step: %+v", rec.Blocked)
	}

	// A destination switched off: a split sends everything to the other one.
	split := config.Node{ID: "s", Kind: config.NodeSplitter}
	w := func(n int) *int { return &n }
	e.route([]config.Node{split, e.up("a", "A"), off(e.up("b", "B"), config.StateBlock)},
		[]config.Edge{cable("e1", "router", "s"), {ID: "e2", From: "s", To: "a", Weight: w(50)}, {ID: "e3", From: "s", To: "b", Weight: w(50)}})
	if rs := e.many(60, 10, func(int) req { return req{} }); count(rs, from("A")) != 60 {
		t.Fatalf("a blocked destination gets nothing: %d of 60 to A", count(rs, from("A")))
	}
	// A split switched off (passing): its biggest share takes it all.
	e.route([]config.Node{off(split, config.StatePass), e.up("a", "A"), e.up("b", "B")},
		[]config.Edge{cable("e1", "router", "s"), {ID: "e2", From: "s", To: "a", Weight: w(30)}, {ID: "e3", From: "s", To: "b", Weight: w(70)}})
	if rs := e.many(40, 10, func(int) req { return req{} }); count(rs, from("B")) != 40 {
		t.Fatalf("a split passed by takes its biggest share: %d of 40 to B", count(rs, from("B")))
	}

	// A match further along, passing: nothing matches it; everything takes "otherwise".
	m := config.Node{ID: "m", Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api"}
	e.route([]config.Node{hdr, off(m, config.StatePass), e.up("a", "A"), e.up("b", "B")},
		[]config.Edge{cable("e1", "router", "h"), cable("e2", "h", "m"), cable("e3", "m", "b"), {ID: "e4", From: "m", To: "a", Branch: config.BranchElse}})
	if r := e.send(req{Path: "/api/x"}); r.From != "A" {
		t.Fatalf("a match switched off matches nothing: /api/x went to %q", r.From)
	}

	// A match off the router: passing, its requests take the everyday route; blocking, they stop.
	dev := config.Node{ID: "dev", Kind: config.NodeMatch, Header: "X-Dev", Value: "1"}
	offRouter := []config.Edge{cable("e1", "router", "dev"), cable("e2", "dev", "b"), cable("e3", "router", "a")}
	e.route([]config.Node{off(dev, config.StatePass), e.up("a", "A"), e.up("b", "B")}, offRouter)
	if r := e.send(req{Header: map[string]string{"X-Dev": "1"}}); r.From != "A" {
		t.Fatalf("a match off the router, passed by: %q", r.From)
	}
	e.route([]config.Node{off(dev, config.StateBlock), e.up("a", "A"), e.up("b", "B")}, offRouter)
	if r := e.send(req{Header: map[string]string{"X-Dev": "1"}}); r.Status != 503 {
		t.Fatalf("a match off the router, blocking: %d", r.Status)
	}
	if r := e.send(req{}); r.From != "A" {
		t.Fatalf("requests it doesn't match go on: %q", r.From)
	}

	// A shadow copy further along, passing: no copies, the request goes on.
	cp := config.Node{ID: "cp", Kind: config.NodeMirror, SampleRatePct: 100}
	e.route([]config.Node{hdr, off(cp, config.StatePass), e.up("a", "A"), e.up("c", "C")},
		[]config.Edge{cable("e1", "router", "h"), cable("e2", "h", "cp"), {ID: "e3", From: "cp", To: "c", Branch: config.BranchCopy}, cable("e4", "cp", "a")})
	rs := e.many(20, 5, func(int) req { return req{} })
	time.Sleep(200 * time.Millisecond)
	for _, r := range rs {
		if r.From != "A" || len(e.hits(r.ID)) != 1 {
			t.Fatalf("a copy switched off copies nothing: %q, %d hits", r.From, len(e.hits(r.ID)))
		}
	}

	// What can't be: an end passing requests on (to nothing), a state that isn't one.
	if code, raw := e.tryRoute([]config.Node{off(e.up("a", "A"), config.StatePass)}, []config.Edge{cable("e1", "router", "a")}); code != 422 || !strings.Contains(string(raw), "nothing to pass") {
		t.Fatalf("an end can't pass: %d %s", code, raw)
	}
	if code, _ := e.tryRoute([]config.Node{off(hdr, "sleep"), e.up("a", "A")}, line); code != 422 {
		t.Fatalf("unknown state: %d", code)
	}
}

func TestStepsInFrontOfTheRouter(t *testing.T) {
	e := newEdge(t)
	// limit → router; the router: If path /api → B, everything else → A. The limit is in front
	// of both: every request passes it, whichever way it goes after.
	e.route([]config.Node{
		{ID: "lim", Kind: config.NodeLimit, LimitRPS: 1, LimitBurst: 1},
		{ID: "m", Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: "/api"},
		e.up("a", "A"), e.up("b", "B"),
	}, []config.Edge{cable("f1", "lim", "router"), cable("e1", "router", "m"), cable("e2", "m", "b"), cable("e3", "router", "a")})

	ip := xff("198.51.100.20")
	first := e.send(req{Path: "/api/x", Header: ip})
	if first.Status != 200 || first.From != "B" {
		t.Fatalf("first: %d from %q", first.Status, first.From)
	}
	if rec := e.rayRecord(first.Ray); strings.Join(rec.Edges, ">") != "f1>e1>e2" {
		t.Fatalf("the way starts at the step in front: %v", rec.Edges)
	}
	for _, p := range []string{"/api/y", "/shop"} {
		if r := e.send(req{Path: p, Header: ip}); r.Status != 429 {
			t.Fatalf("%s: the limit in front counts every route: %d from %q", p, r.Status, r.From)
		}
	}

	// In front of the router: one line of one-way steps.
	w := 100
	if code, raw := e.tryRoute([]config.Node{{ID: "s", Kind: config.NodeSplitter}, e.up("a", "A")},
		[]config.Edge{{ID: "f1", From: "s", To: "router", Weight: &w}, cable("e1", "router", "a")}); code != 422 || !strings.Contains(string(raw), "in front of the routes") {
		t.Fatalf("a split in front: %d %s", code, raw)
	}
	if code, _ := e.tryRoute([]config.Node{{ID: "x", Kind: config.NodeLimit, LimitRPS: 5}, {ID: "y", Kind: config.NodeLimit, LimitRPS: 5}, e.up("a", "A")},
		[]config.Edge{cable("f1", "x", "router"), cable("f2", "y", "router"), cable("e1", "router", "a")}); code != 422 {
		t.Fatalf("two steps handing to the router: %d", code)
	}
}

// The cable from the site into its first step in front, removed: nothing goes in, and the
// steps and their cables stay as they were. Cabled again, everything works as before.
func TestSiteCableUnplugged(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{
		{ID: "clean", Kind: config.NodeClean, Masking: &config.Masking{}},
		{ID: "lim", Kind: config.NodeLimit, LimitRPS: 100, LimitBurst: 100},
		e.up("a", "A"),
	}, []config.Edge{cable("f1", "clean", "lim"), cable("f2", "lim", "router"), cable("e1", "router", "a")})
	if r := e.send(req{}); r.Status != 200 || r.From != "A" {
		t.Fatalf("plugged in: %d from %q", r.Status, r.From)
	}

	plug := func(off bool) {
		t.Helper()
		d := e.site
		d.Routes.Unplugged = off
		if code, raw := e.apiCall("POST", "/v1/changeset", map[string]any{"summary": "e2e", "sites": []config.Domain{d}}); code != 200 {
			t.Fatalf("save: %d %s", code, raw)
		}
		e.site = d
	}
	plug(true)
	if r := e.send(req{}); r.Status != 502 || !strings.Contains(r.Body, "site_not_connected") || len(r.Got) != 0 {
		t.Fatalf("unplugged: %d %q, %d reached a backend", r.Status, r.Body, len(r.Got))
	}
	if f := e.site.Routes.Front(); strings.Join(f, ">") != "clean>lim" {
		t.Fatalf("the steps in front stay as they were: %v", f)
	}
	plug(false)
	if r := e.send(req{}); r.Status != 200 || r.From != "A" {
		t.Fatalf("cabled again: %d from %q", r.Status, r.From)
	}

	// The site's cable moved to another end, like any cable: requests start there.
	e.route([]config.Node{
		{ID: "clean", Kind: config.NodeClean, Masking: &config.Masking{}},
		e.up("a", "A"), e.up("b", "B"),
	}, []config.Edge{cable("f1", "clean", "router"), cable("e1", "router", "a")})
	d := e.site
	d.Routes.Entry = "b"
	if code, raw := e.apiCall("POST", "/v1/changeset", map[string]any{"summary": "e2e", "sites": []config.Domain{d}}); code != 200 {
		t.Fatalf("save: %d %s", code, raw)
	}
	if r := e.send(req{}); r.Status != 200 || r.From != "B" {
		t.Fatalf("the site's cable on B: %d from %q", r.Status, r.From)
	}
}

func TestFirewallStep(t *testing.T) {
	e := newEdge(t)
	sqli := "/products?id=" + url.QueryEscape("1' OR '1'='1")
	fw := func(mode string) config.Node {
		return config.Node{ID: "fw", Kind: config.NodeFirewall, WAF: &config.WAF{Mode: mode, Ruleset: "owasp-crs-v4", Paranoia: 1, AnomalyThreshold: 5}, AllowIPs: []string{"10.0.0.0/8"}}
	}
	browser := map[string]string{"User-Agent": "Mozilla/5.0", "Accept": "text/html", "X-Forwarded-For": "198.51.100.7"}
	e.route([]config.Node{fw("prevention"), e.up("a", "A")}, []config.Edge{cable("f1", "fw", "router"), cable("e1", "router", "a")})

	if r := e.send(req{Path: sqli, Header: browser}); r.Status != 403 || len(r.Got) != 0 {
		t.Fatalf("SQL injection: %d, backend got %d", r.Status, len(r.Got))
	}
	if r := e.send(req{Path: "/products?id=42", Header: browser}); r.Status != 200 || r.From != "A" {
		t.Fatalf("a clean request: %d", r.Status)
	}
	// The body is checked too, and still reaches the service whole when it is clean.
	post := map[string]string{"User-Agent": "Mozilla/5.0", "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": "198.51.100.7"}
	if r := e.send(req{Method: "POST", Path: "/form", Header: post, Body: "q=" + url.QueryEscape("1' OR '1'='1")}); r.Status != 403 {
		t.Fatalf("SQL injection in the body: %d", r.Status)
	}
	if r := e.send(req{Method: "POST", Path: "/form", Header: post, Body: "q=shoes"}); r.Status != 200 || len(r.Got) != 1 || r.Got[0].BodySum != sum([]byte("q=shoes")) {
		t.Fatalf("a clean body passes whole: %d %+v", r.Status, r.Got)
	}
	allowed := map[string]string{"User-Agent": "Mozilla/5.0", "Accept": "text/html", "X-Forwarded-For": "10.1.2.3"}
	if r := e.send(req{Path: sqli, Header: allowed}); r.Status != 200 {
		t.Fatalf("a listed address passes unchecked: %d", r.Status)
	}
	var events struct {
		Events []struct {
			Action, Path string
		} `json:"events"`
	}
	e.apiJSON("GET", "/v1/domains/"+e.site.ID+"/waf/events", nil, 200, &events)
	if len(events.Events) < 2 || events.Events[0].Action != "blocked" {
		t.Fatalf("the Security tab lists what it stopped: %+v", events.Events)
	}

	// "Allow for this endpoint only" from the Security tab goes to the firewall step.
	code, raw := e.apiCall("POST", "/v1/domains/"+e.site.ID+"/waf/exclusions", map[string]string{"rule_id": "942100", "path": "/products"})
	if code != 200 {
		t.Fatalf("exclusion: %d %s", code, raw)
	}
	var d config.Domain
	_ = json.Unmarshal(raw, &d)
	for _, n := range d.Routes.Nodes {
		if n.ID == "fw" && (n.WAF == nil || len(n.WAF.Exclusions) != 1 || n.WAF.Exclusions[0].Path != "/products") {
			t.Fatalf("the step keeps the exclusion: %+v", n.WAF)
		}
	}

	// Watching: it lets the request through and still writes it down.
	e.route([]config.Node{fw("detection"), e.up("a", "A")}, []config.Edge{cable("f1", "fw", "router"), cable("e1", "router", "a")})
	if r := e.send(req{Path: "/search?q=" + url.QueryEscape("<script>alert(1)</script>"), Header: browser}); r.Status != 200 {
		t.Fatalf("watching: %d", r.Status)
	}
	if code, _ := e.tryRoute([]config.Node{{ID: "fw", Kind: config.NodeFirewall, WAF: &config.WAF{Mode: "loud", Paranoia: 9}}, e.up("a", "A")}, []config.Edge{cable("f1", "fw", "router"), cable("e1", "router", "a")}); code != 422 {
		t.Fatalf("bad firewall settings: %d", code)
	}
}

func TestCountriesStep(t *testing.T) {
	e := newEdge(t)
	geo := func(mode string, countries ...string) config.Node {
		return config.Node{ID: "geo", Kind: config.NodeGeo, Geo: &config.GeoIP{Mode: mode, Country: countries, AllowIP: []string{"10.9.9.9"}}}
	}
	from := func(cc, ip string) map[string]string { return map[string]string{"CF-IPCountry": cc, "X-Forwarded-For": ip} }
	edges := []config.Edge{cable("e1", "router", "geo"), cable("e2", "geo", "a")}

	e.route([]config.Node{geo("block", "ID"), e.up("a", "A")}, edges)
	if r := e.send(req{Header: from("ID", "198.51.100.1")}); r.Status != 403 || len(r.Got) != 0 || !strings.Contains(r.Body, "blocked_region") {
		t.Fatalf("a blocked country: %d %s", r.Status, r.Body)
	}
	if r := e.send(req{Header: from("SG", "198.51.100.1")}); r.Status != 200 {
		t.Fatalf("another country: %d", r.Status)
	}
	if r := e.send(req{Header: from("ID", "10.9.9.9")}); r.Status != 200 {
		t.Fatalf("an always-allowed address: %d", r.Status)
	}
	e.route([]config.Node{geo("allow", "SG"), e.up("a", "A")}, edges)
	if r := e.send(req{Header: from("ID", "198.51.100.1")}); r.Status != 403 {
		t.Fatalf("only SG may come in: ID got %d", r.Status)
	}
	if r := e.send(req{Header: from("SG", "198.51.100.1")}); r.Status != 200 {
		t.Fatalf("SG: %d", r.Status)
	}
	if code, _ := e.tryRoute([]config.Node{geo("allow"), e.up("a", "A")}, edges); code != 422 {
		t.Fatalf("allow with no countries locks everyone out: %d", code)
	}
}

func TestCleanErrorsStep(t *testing.T) {
	e := newEdge(t)
	e.site.Sanitizer = []config.SanitizerRule{{ID: "r1", MatchStatus: []int{500}, Action: "rewrite", RewriteBody: `{"error":"something went wrong"}`, RewriteType: "application/json"}}
	leak := text(url.Values{"status": {"500"}, "body": {"panic: db password=hunter2 at main.go:42"}})

	// Without the step the service's own error goes out.
	e.route([]config.Node{e.up("a", "A")}, []config.Edge{cable("e1", "router", "a")})
	if r := e.send(req{Path: leak}); !strings.Contains(r.Body, "hunter2") {
		t.Fatalf("no clean step: %s", r.Body)
	}
	// With it, the site's rules clean what comes back through it.
	e.route([]config.Node{{ID: "cl", Kind: config.NodeClean, Masking: &config.Masking{MaskTokens: true}}, e.up("a", "A")}, []config.Edge{cable("e1", "router", "cl"), cable("e2", "cl", "a")})
	r := e.send(req{Path: leak})
	if r.Status != 500 || strings.Contains(r.Body, "hunter2") || !strings.Contains(r.Body, "something went wrong") {
		t.Fatalf("cleaned: %d %s", r.Status, r.Body)
	}
	if rec := e.rayRecord(r.Ray); !rec.Sanitized || !strings.Contains(rec.RawResponse, "hunter2") {
		t.Fatalf("the request log keeps both: %+v", rec)
	}
	if r := e.send(req{Path: text(url.Values{"body": {"fine"}})}); r.Status != 200 || r.Body != "fine" {
		t.Fatalf("answers no rule names pass: %d %q", r.Status, r.Body)
	}
}

func TestLoginStepKinds(t *testing.T) {
	e := newEdge(t)
	const key = "ayk_e2e_key_0123456789abcdef"
	keys := config.Node{ID: "in", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "api_key", APIHeader: "X-API-Key", APIKeys: []config.APIKey{{ID: "k1", Label: "ci", Key: key}}, SkipPaths: []string{"/health"}}}
	edges := []config.Edge{cable("e1", "router", "in"), cable("e2", "in", "a")}
	e.route([]config.Node{keys, e.up("a", "A")}, edges)
	if r := e.send(req{}); r.Status != 401 || len(r.Got) != 0 {
		t.Fatalf("no key: %d", r.Status)
	}
	if r := e.send(req{Header: map[string]string{"X-API-Key": "ayk_wrong"}}); r.Status != 401 {
		t.Fatalf("a wrong key: %d", r.Status)
	}
	if r := e.send(req{Header: map[string]string{"X-API-Key": key}}); r.Status != 200 || r.From != "A" {
		t.Fatalf("the key: %d", r.Status)
	}
	if r := e.send(req{Path: "/health"}); r.Status != 200 {
		t.Fatalf("a skipped path: %d", r.Status)
	}
	// The dashboard sees the key's label and start, never the key or its hash; saving what it
	// has (no key) keeps the key working.
	code, raw := e.apiCall("GET", "/v1/domains/"+e.site.ID, nil)
	if code != 200 || strings.Contains(string(raw), key) || strings.Contains(string(raw), `"hash"`) || !strings.Contains(string(raw), `"prefix":"ayk_e2e_"`) {
		t.Fatalf("what the dashboard gets: %s", raw)
	}
	e.route(e.site.Routes.Nodes[1:], e.site.Routes.Edges)
	if r := e.send(req{Header: map[string]string{"X-API-Key": key}}); r.Status != 200 {
		t.Fatalf("saved again without the key: %d", r.Status)
	}

	// People with passwords.
	people := config.Node{ID: "in", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "basic", Realm: "Staff", Users: []config.BasicUser{{Name: "ops", Password: "open sesame 42"}, {Name: "qa", Password: "correct horse"}}}}
	e.route([]config.Node{people, e.up("a", "A")}, edges)
	basic := func(u, p string) map[string]string {
		hr, _ := http.NewRequest("GET", "/", nil)
		hr.SetBasicAuth(u, p)
		return map[string]string{"Authorization": hr.Header.Get("Authorization")}
	}
	r := e.send(req{})
	if r.Status != 401 || !strings.Contains(r.Header.Get("WWW-Authenticate"), `realm="Staff"`) {
		t.Fatalf("asks for a password: %d %v", r.Status, r.Header)
	}
	for _, c := range [][2]string{{"ops", "open sesame 42"}, {"qa", "correct horse"}} {
		if r := e.send(req{Header: basic(c[0], c[1])}); r.Status != 200 {
			t.Fatalf("%s: %d", c[0], r.Status)
		}
	}
	if r := e.send(req{Header: basic("ops", "correct horse")}); r.Status != 401 {
		t.Fatalf("someone else's password: %d", r.Status)
	}
	e.route(e.site.Routes.Nodes[1:], e.site.Routes.Edges)
	if r := e.send(req{Header: basic("qa", "correct horse")}); r.Status != 200 {
		t.Fatalf("saved again without passwords: %d", r.Status)
	}
	if code, _ := e.tryRoute([]config.Node{{ID: "in", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "basic", Users: []config.BasicUser{{Name: "x", Password: "short"}}}}, e.up("a", "A")}, edges); code != 422 {
		t.Fatalf("a short password: %d", code)
	}
}

func TestRateLimitByHeader(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "lim", Kind: config.NodeLimit, LimitRPS: 1, LimitBurst: 1, LimitKey: "header", LimitHeader: "X-Client", LimitStatus: 503, AllowIPs: []string{"10.7.7.7"}}, e.up("a", "A")},
		[]config.Edge{cable("e1", "router", "lim"), cable("e2", "lim", "a")})
	as := func(client string) map[string]string { return map[string]string{"X-Client": client, "X-Forwarded-For": "198.51.100.9"} }
	if r := e.send(req{Header: as("one")}); r.Status != 200 {
		t.Fatalf("one, first: %d", r.Status)
	}
	if r := e.send(req{Header: as("one")}); r.Status != 503 || r.Header.Get("Retry-After") == "" {
		t.Fatalf("one, again: %d (the step answers 503)", r.Status)
	}
	if r := e.send(req{Header: as("two")}); r.Status != 200 {
		t.Fatalf("two counts on its own, from the same address: %d", r.Status)
	}
	for i := 0; i < 3; i++ {
		if r := e.send(req{Header: map[string]string{"X-Client": "one", "X-Forwarded-For": "10.7.7.7"}}); r.Status != 200 {
			t.Fatalf("a listed address is never limited: %d", r.Status)
		}
	}
}

func TestCacheStepPathsAndCoalesce(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{{ID: "c", Kind: config.NodeCache, CacheTTLS: 60, CachePaths: []string{"/static"}, CacheCoalesce: true}, e.up("a", "A")},
		[]config.Edge{cable("e1", "router", "c"), cable("e2", "c", "a")})
	e.be["A"].setDelay(300 * time.Millisecond)
	var hitOrMerged atomic.Int64
	rs := e.many(20, 20, func(int) req { return req{Path: "/static/app.js"} })
	for _, r := range rs {
		if r.Status != 200 || r.From != "A" {
			t.Fatalf("burst: %d from %q", r.Status, r.From)
		}
		if c := r.Header.Get("Ayana-Cache"); c == "COALESCED" || c == "HIT" {
			hitOrMerged.Add(1)
		}
	}
	if calls, _ := e.be["A"].stats(); calls != 1 || hitOrMerged.Load() != 19 {
		t.Fatalf("20 identical GETs at once cost the service %d calls (want 1); %d shared", calls, hitOrMerged.Load())
	}
	e.resetBackends()
	for i := 0; i < 3; i++ {
		if r := e.send(req{Path: "/other"}); r.Header.Get("Ayana-Cache") != "" {
			t.Fatalf("a path it doesn't keep: %q", r.Header.Get("Ayana-Cache"))
		}
	}
	if calls, _ := e.be["A"].stats(); calls != 3 {
		t.Fatalf("paths outside its list go to the service each time: %d", calls)
	}
}

func TestConditionStep(t *testing.T) {
	e := newEdge(t)
	path := func(id, v string) config.Node { return config.Node{ID: id, Kind: config.NodeMatch, MatchOn: config.MatchPath, Value: v} }
	// Rules, tried top to bottom, each with its own cable:
	//   write: path /api and POST, mark it → B
	//   read:  path /api → C
	//   staff: header X-Staff: 1, ask for a password → B
	//   else → A
	cond := config.Node{ID: "cond", Kind: config.NodeCondition, Rules: []config.Rule{
		{ID: "write", Match: []config.Node{path("m-w-path", "/api"), {ID: "m-w-method", Kind: config.NodeMatch, MatchOn: config.MatchMethod, Value: "POST"}},
			Steps: []config.Node{{ID: "s-w-h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-Area": "write"}}}},
		{ID: "read", Match: []config.Node{path("m-r-path", "/api")}},
		{ID: "staff", Match: []config.Node{{ID: "m-s-h", Kind: config.NodeMatch, Header: "X-Staff", Value: "1"}},
			Steps: []config.Node{{ID: "s-s-login", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "basic", Users: []config.BasicUser{{Name: "ops", Password: "open sesame 42"}}}}}},
	}}
	edges := []config.Edge{cable("e1", "router", "cond"),
		{ID: "c-write", From: "cond", To: "b", Branch: "write"}, {ID: "c-read", From: "cond", To: "c", Branch: "read"},
		{ID: "c-staff", From: "cond", To: "b", Branch: "staff"}, {ID: "c-else", From: "cond", To: "a", Branch: config.BranchElse}}
	ends := []config.Node{e.up("a", "A"), e.up("b", "B"), e.up("c", "C")}
	with := func(c config.Node) []config.Node { return append([]config.Node{c}, ends...) }
	e.route(with(cond), edges)

	hr, _ := http.NewRequest("GET", "/", nil)
	hr.SetBasicAuth("ops", "open sesame 42")
	staff := map[string]string{"X-Staff": "1", "Authorization": hr.Header.Get("Authorization")}

	if r := e.send(req{Method: "POST", Path: "/api/orders", Body: "{}"}); r.From != "B" || r.Got[0].Header.Get("X-Area") != "write" {
		t.Fatalf("the first rule that fits, with its steps: %d from %q %v", r.Status, r.From, r.Got)
	}
	r := e.send(req{Path: "/api/orders"})
	if r.From != "C" || r.Got[0].Header.Get("X-Area") != "" {
		t.Fatalf("the next rule: from %q", r.From)
	}
	if rec := e.rayRecord(r.Ray); strings.Join(rec.Edges, ">") != "e1>c-read" {
		t.Fatalf("recorded with the rule's own cable: %v", rec.Edges)
	}
	if r := e.send(req{Path: "/home", Header: map[string]string{"X-Staff": "1"}}); r.Status != 401 || len(r.Got) != 0 {
		t.Fatalf("a rule's login asks first: %d", r.Status)
	}
	if r := e.send(req{Path: "/home", Header: staff}); r.Status != 200 || r.From != "B" {
		t.Fatalf("signed in, out down the rule's cable: %d from %q", r.Status, r.From)
	}
	if r := e.send(req{Path: "/home"}); r.From != "A" {
		t.Fatalf("no rule fits: else, from %q", r.From)
	}

	// The password in a rule is kept as a hash and never shown; saving again keeps it.
	code, raw := e.apiCall("GET", "/v1/domains/"+e.site.ID, nil)
	if code != 200 || strings.Contains(string(raw), "open sesame") || strings.Contains(string(raw), "$2a$") {
		t.Fatalf("a secret in a condition leaked: %s", raw)
	}
	e.route(e.site.Routes.Nodes[1:], e.site.Routes.Edges)
	if r := e.send(req{Path: "/home", Header: staff}); r.Status != 200 {
		t.Fatalf("saved again without the password: %d", r.Status)
	}

	// A rule switched off is skipped; a check switched off is left out of its rule.
	off := cond
	off.Rules = append([]config.Rule{}, cond.Rules...)
	off.Rules[1].State = config.StatePass
	off.Rules[0].Match = []config.Node{cond.Rules[0].Match[0], {ID: "m-w-method", Kind: config.NodeMatch, MatchOn: config.MatchMethod, Value: "POST", State: config.StatePass}}
	e.route(with(off), edges)
	if r := e.send(req{Path: "/api/orders"}); r.From != "B" || r.Got[0].Header.Get("X-Area") != "write" {
		t.Fatalf("without its method check, the write rule takes a GET; the read rule is off: from %q", r.From)
	}
	// The whole condition switched off, passing: everything goes down else.
	whole := cond
	whole.State = config.StatePass
	e.route(with(whole), edges)
	if r := e.send(req{Method: "POST", Path: "/api/orders", Body: "{}"}); r.From != "A" {
		t.Fatalf("a condition switched off: from %q", r.From)
	}
	// A rule with no cable yet: 502 for what it takes, the others still work.
	e.route(with(cond), []config.Edge{edges[0], edges[2], edges[4]})
	if r := e.send(req{Method: "POST", Path: "/api/x", Body: "{}"}); r.Status != 502 {
		t.Fatalf("a rule without a cable: %d", r.Status)
	}
	if r := e.send(req{Path: "/api/x"}); r.From != "C" {
		t.Fatalf("the other rules still: from %q", r.From)
	}

	// What can't be: a cable for no rule, a second cable for one rule, a split or an end in a
	// rule's steps, something not a match as what a rule checks.
	for name, try := range map[string]func() (int, []byte){
		"a cable for no rule": func() (int, []byte) {
			return e.tryRoute(with(cond), append(edges[:1:1], config.Edge{ID: "x", From: "cond", To: "a", Branch: "nope"}))
		},
		"two cables for one rule": func() (int, []byte) {
			return e.tryRoute(with(cond), append(append([]config.Edge{}, edges...), config.Edge{ID: "x", From: "cond", To: "a", Branch: "read"}))
		},
		"an end in a rule's steps": func() (int, []byte) {
			bad := cond
			bad.Rules = []config.Rule{{ID: "r", Steps: []config.Node{e.up("x", "B")}}}
			return e.tryRoute(with(bad), edges[:1])
		},
		"a limit as what a rule checks": func() (int, []byte) {
			bad := cond
			bad.Rules = []config.Rule{{ID: "r", Match: []config.Node{{ID: "l", Kind: config.NodeLimit, LimitRPS: 5}}}}
			return e.tryRoute(with(bad), edges[:1])
		},
	} {
		if code, raw := try(); code != 422 {
			t.Fatalf("%s: %d %s", name, code, raw)
		}
	}
}

// A group block's ways in and out on the map are port steps: they pass requests on, untouched.
func TestPortsPassRequestsOn(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{
		{ID: "in1", Kind: config.NodePort},
		{ID: "h", Kind: config.NodeHeaders, SetRequest: map[string]string{"X-In-Group": "yes"}},
		{ID: "out1", Kind: config.NodePort},
		e.up("a", "A"),
	}, []config.Edge{cable("e1", "router", "in1"), cable("e2", "in1", "h"), cable("e3", "h", "out1"), cable("e4", "out1", "a")})
	r := e.send(req{Method: "POST", Path: "/x?y=1", Body: "body"})
	if r.Status != 200 || r.From != "A" || r.Got[0].Header.Get("X-In-Group") != "yes" || r.Got[0].Path != "/x" || r.Got[0].Query != "y=1" || r.Got[0].BodySum != sum([]byte("body")) {
		t.Fatalf("through the ports: %d %+v", r.Status, r.Got)
	}
	if rec := e.rayRecord(r.Ray); strings.Join(rec.Edges, ">") != "e1>e2>e3>e4" {
		t.Fatalf("its cables: %v", rec.Edges)
	}
	if code, _ := e.tryRoute([]config.Node{{ID: "p", Kind: config.NodePort}, e.up("a", "A"), e.up("b", "B")}, []config.Edge{cable("e1", "router", "p"), cable("e2", "p", "a"), cable("e3", "p", "b")}); code != 422 {
		t.Fatalf("a port has one way on: %d", code)
	}
}

func TestSplitAndBalanceSwitchedOff(t *testing.T) {
	e := newEdge(t)
	w := func(n int) *int { return &n }
	split := config.Node{ID: "s", Kind: config.NodeSplitter, State: config.StatePass, PassTo: "e3"}
	edges := []config.Edge{cable("e1", "router", "s"), {ID: "e2", From: "s", To: "a", Weight: w(80)}, {ID: "e3", From: "s", To: "b", Weight: w(20)}}
	e.route([]config.Node{split, e.up("a", "A"), e.up("b", "B")}, edges)
	if rs := e.many(40, 10, func(int) req { return req{} }); count(rs, from("B")) != 40 {
		t.Fatalf("switched off, everything takes the cable picked for it: %d of 40 to B", count(rs, from("B")))
	}
	bal := config.Node{ID: "s", Kind: config.NodeBalance, State: config.StatePass}
	e.route([]config.Node{bal, e.up("a", "A"), e.up("b", "B")}, []config.Edge{cable("e1", "router", "s"), cable("e2", "s", "a"), cable("e3", "s", "b")})
	if rs := e.many(40, 10, func(int) req { return req{} }); count(rs, from("A")) != 40 {
		t.Fatalf("a balancer switched off: its first cable: %d of 40 to A", count(rs, from("A")))
	}
	bad := split
	bad.PassTo = "nope"
	if code, _ := e.tryRoute([]config.Node{bad, e.up("a", "A"), e.up("b", "B")}, edges); code != 422 {
		t.Fatalf("a pass_to that isn't one of its cables: %d", code)
	}
}

func TestSiteChecksBecomeSteps(t *testing.T) {
	e := newEdge(t)
	// Saved the old way: the site's rate limit and cache switched on, a route behind them.
	d := e.site
	d.Routes = config.RouteGraph{Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, e.up("a", "A")}, Edges: []config.Edge{cable("e1", "router", "a")}}
	d.Pipeline.RateLimit = config.RateLimit{Enabled: true, RPS: 1, Burst: 1, Key: "ip", Status: 429}
	d.Pipeline.Cache.Enabled = true
	var saved config.Domain
	e.apiJSON("PUT", "/v1/domains/"+d.ID, map[string]any{"config": d}, 200, &saved)

	kinds := map[string]config.Node{}
	for _, n := range saved.Routes.Nodes {
		kinds[string(n.Kind)] = n
	}
	if _, ok := kinds["limit"]; !ok || saved.Pipeline.RateLimit.Enabled || saved.Pipeline.Cache.Enabled {
		t.Fatalf("the checks become steps and their switches go off: %+v", saved.Routes.Nodes)
	}
	front := saved.Routes.Front()
	if len(front) != 2 || front[0] != kinds["limit"].ID || front[1] != kinds["cache"].ID {
		t.Fatalf("in front of the router, in the order a request met them: %v", front)
	}
	ip := xff("198.51.100.30")
	if r := e.send(req{Path: "/x", Header: ip}); r.Status != 200 {
		t.Fatalf("first: %d", r.Status)
	}
	if r := e.send(req{Path: "/x", Header: ip}); r.Status != 429 {
		t.Fatalf("the limit still holds: %d", r.Status)
	}
	// Saved again as the dashboard has it: nothing doubles.
	e.apiJSON("PUT", "/v1/domains/"+d.ID, map[string]any{"config": saved}, 200, &saved)
	if n := len(saved.Routes.Front()); n != 2 {
		t.Fatalf("saving again adds nothing: %d steps in front", n)
	}
}
