package router

import (
	"bytes"
	"compress/gzip"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"ayana/pkg/config"
)

// The newer steps: ban (with its caught cable), a sticky split, CORS, a size limit, gzip.

func graph(nodes []config.Node, edges ...config.Edge) config.Domain {
	d := config.Domain{ID: "shop", Host: "shop.example.com", Routes: config.RouteGraph{Nodes: append([]config.Node{{ID: "router", Kind: config.NodeRouter}}, nodes...), Edges: edges}}
	d.Defaults()
	return d
}

func edge(id, from, to string) config.Edge { return config.Edge{ID: id, From: from, To: to} }

func branchEdge(id, from, to, branch string) config.Edge {
	return config.Edge{ID: id, From: from, To: to, Branch: branch}
}

func weighted(id, from, to string, w int) config.Edge {
	return config.Edge{ID: id, From: from, To: to, Weight: &w}
}

func from(rt http.Handler, ip, path string, hdr ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "http://shop.example.com"+path, nil)
	r.RemoteAddr = net.JoinHostPort(ip, "4000")
	for i := 0; i+1 < len(hdr); i += 2 {
		r.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, r)
	return rec
}

// who answers with its name, and remembers the headers of the last request it got.
func who(t *testing.T, name string, status int) (*httptest.Server, *atomic.Value) {
	t.Helper()
	var last atomic.Value
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return
		}
		last.Store(r.Header.Clone())
		w.WriteHeader(status)
		io.WriteString(w, name)
	}))
	t.Cleanup(s.Close)
	return s, &last
}

func TestBanDecoyThenBanned(t *testing.T) {
	app, _ := who(t, "app", 200)
	rt, hub := setup(t, graph([]config.Node{
		{ID: "ban", Kind: config.NodeBan},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
	}, edge("e1", "router", "ban"), edge("e2", "ban", "u")))

	if rec := from(rt, "203.0.113.5", "/"); rec.Code != 200 || rec.Body.String() != "app" {
		t.Fatalf("an ordinary visit goes on: %d %q", rec.Code, rec.Body.String())
	}
	if rec := from(rt, "203.0.113.5", "/.env"); rec.Code != 404 {
		t.Fatalf("a decoy path gets a 404, got %d", rec.Code)
	}
	if rec := from(rt, "203.0.113.5", "/"); rec.Code != 403 || !strings.Contains(rec.Body.String(), "banned") {
		t.Fatalf("the same address is kept off now: %d %s", rec.Code, rec.Body.String())
	}
	if hub.Recent("shop", 1)[0].Blocked != "ban" {
		t.Fatalf("a caught request is counted as a ban")
	}
	if rec := from(rt, "203.0.113.9", "/"); rec.Code != 200 {
		t.Fatalf("somebody else is not: %d", rec.Code)
	}
	if got := rt.Bans("shop"); len(got) != 1 || got[0].IP != "203.0.113.5" || got[0].Node != "ban" || got[0].Hits < 2 {
		t.Fatalf("the list: %+v", got)
	}
	if !rt.Unban("shop", "ban", "203.0.113.5") || rt.Unban("shop", "ban", "203.0.113.5") {
		t.Fatal("unban lets one off once")
	}
	if rec := from(rt, "203.0.113.5", "/"); rec.Code != 200 {
		t.Fatalf("let off: %d", rec.Code)
	}
}

func TestBanLeavesWhoIsListedAlone(t *testing.T) {
	app, _ := who(t, "app", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "ban", Kind: config.NodeBan, AllowIPs: []string{"203.0.113.0/24"}},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
	}, edge("e1", "router", "ban"), edge("e2", "ban", "u")))
	if rec := from(rt, "203.0.113.5", "/.env"); rec.Code != 200 {
		t.Fatalf("a listed address is never caught: %d", rec.Code)
	}
	if len(rt.Bans("shop")) != 0 {
		t.Fatal("nobody banned")
	}
}

func TestBanCaughtCableGoesToItsOwnService(t *testing.T) {
	app, appSeen := who(t, "app", 200)
	trap, trapSeen := who(t, "trap", 200)
	rt, hub := setup(t, graph([]config.Node{
		{ID: "ban", Kind: config.NodeBan},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
		{ID: "t", Kind: config.NodeUpstream, Address: trap.URL},
	}, edge("e1", "router", "ban"), edge("e2", "ban", "u"), branchEdge("e3", "ban", "t", config.BranchCaught)))

	rec := from(rt, "198.51.100.7", "/.git/config")
	if rec.Body.String() != "trap" {
		t.Fatalf("the caught visitor reaches the caught cable: %d %q", rec.Code, rec.Body.String())
	}
	h := trapSeen.Load().(http.Header)
	if h.Get("X-Ayana-Caught") != "honeypot" || h.Get("X-Ayana-Ban-Step") != "ban" {
		t.Fatalf("the service is told why: %v", h)
	}
	// The map draws traffic from the cables a request crossed: the caught one, never the way on.
	edges := strings.Join(hub.Recent("shop", 1)[0].Edges, " ")
	if !strings.Contains(edges, "e3") || strings.Contains(edges, "e2") {
		t.Fatalf("a caught request crosses the caught cable only, got %q", edges)
	}
	// Back again: banned, and still sent to the trap, saying so.
	if rec := from(rt, "198.51.100.7", "/"); rec.Body.String() != "trap" {
		t.Fatalf("a banned visitor keeps going to the trap: %q", rec.Body.String())
	}
	if trapSeen.Load().(http.Header).Get("X-Ayana-Caught") != "banned" {
		t.Fatal("banned, not honeypot")
	}
	// Everyone else is unaffected, and cannot pretend to be caught or to come from the ban.
	if rec := from(rt, "198.51.100.8", "/", "X-Ayana-Caught", "honeypot"); rec.Body.String() != "app" {
		t.Fatalf("others reach the app: %q", rec.Body.String())
	}
	if appSeen.Load().(http.Header).Get("X-Ayana-Caught") != "" {
		t.Fatal("a visitor can't send the caught header to a service")
	}
}

func TestBanRefuseKeepsRepeatVisitsOffTheCaughtCable(t *testing.T) {
	app, _ := who(t, "app", 200)
	trap, _ := who(t, "trap", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "ban", Kind: config.NodeBan, BanRefuse: true},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
		{ID: "t", Kind: config.NodeUpstream, Address: trap.URL},
	}, edge("e1", "router", "ban"), edge("e2", "ban", "u"), branchEdge("e3", "ban", "t", config.BranchCaught)))
	if rec := from(rt, "198.51.100.7", "/.env"); rec.Body.String() != "trap" {
		t.Fatalf("the first request goes to the trap: %q", rec.Body.String())
	}
	if rec := from(rt, "198.51.100.7", "/"); rec.Code != 403 {
		t.Fatalf("the rest get a refusal: %d", rec.Code)
	}
}

func TestBanCountsRefusedAnswers(t *testing.T) {
	nothing, _ := who(t, "no", 404)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "ban", Kind: config.NodeBan, BanStrikes: 3},
		{ID: "u", Kind: config.NodeUpstream, Address: nothing.URL},
	}, edge("e1", "router", "ban"), edge("e2", "ban", "u")))
	for i := 0; i < 2; i++ {
		if rec := from(rt, "192.0.2.50", "/missing"); rec.Code != 404 {
			t.Fatalf("answer %d: %d", i, rec.Code)
		}
	}
	if len(rt.Bans("shop")) != 0 {
		t.Fatal("two are not enough")
	}
	from(rt, "192.0.2.50", "/missing")
	if got := rt.Bans("shop"); len(got) != 1 || got[0].IP != "192.0.2.50" {
		t.Fatalf("the third is a ban: %+v", got)
	}
	if rec := from(rt, "192.0.2.50", "/"); rec.Code != 403 {
		t.Fatalf("banned now: %d", rec.Code)
	}
}

func TestBanSurvivesAChangeOfRoutes(t *testing.T) {
	app, _ := who(t, "app", 200)
	d := graph([]config.Node{
		{ID: "ban", Kind: config.NodeBan},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
	}, edge("e1", "router", "ban"), edge("e2", "ban", "u"))
	rt, _ := setup(t, d)
	from(rt, "192.0.2.77", "/.env")
	d.Routes.Nodes[1].BanMinutes = 5 // an edit to the step
	rt.Swap([]config.Domain{d}, nil)
	if rec := from(rt, "192.0.2.77", "/"); rec.Code != 403 {
		t.Fatalf("a change of settings does not let anyone off: %d", rec.Code)
	}
	d.Routes.Nodes = d.Routes.Nodes[:1]
	d.Routes.Edges = nil
	rt.Swap([]config.Domain{d}, nil)
	if len(rt.Bans("shop")) != 0 {
		t.Fatal("a step that is gone forgets its list")
	}
}

/* ---------------- match on where it came from ---------------- */

// route: router → match → B (the match's cable), router → A (everyone else).
func originSite(t *testing.T, m config.Node) *Router {
	a, _ := who(t, "A", 200)
	b, _ := who(t, "B", 200)
	m.ID, m.Kind, m.MatchOn = "m", config.NodeMatch, config.MatchOrigin
	rt, _ := setup(t, graph([]config.Node{m,
		{ID: "ua", Kind: config.NodeUpstream, Address: a.URL},
		{ID: "ub", Kind: config.NodeUpstream, Address: b.URL},
	}, edge("e1", "router", "m"), edge("e2", "m", "ub"), edge("e3", "router", "ua")))
	rt.SetTrusted([]string{"127.0.0.0/8", "10.0.0.0/8"}) // a tunnel on a private network
	return rt
}

func TestMatchOriginKinds(t *testing.T) {
	// peer, headers → who answers
	type visit struct {
		peer string
		hdr  []string
		want string
	}
	cf := []string{"CF-Connecting-IP", "203.0.113.9"}
	check := func(value string, visits []visit) {
		t.Helper()
		rt := originSite(t, config.Node{Value: value})
		for _, v := range visits {
			if got := from(rt, v.peer, "/", v.hdr...).Body.String(); got != v.want {
				t.Fatalf("%s from %s %v: %q, want %q", value, v.peer, v.hdr, got, v.want)
			}
		}
	}
	// a tunnel on the Docker network, cloudflared on this machine; the LAN and this machine
	// directly are not tunnels, and the internet can't pass as one.
	check("tunnel", []visit{
		{"10.0.1.38", cf, "B"},
		{"127.0.0.1", cf, "B"},
		{"192.168.1.5", nil, "A"},
		{"127.0.0.1", nil, "A"},
		{"203.0.113.77", cf, "A"},
	})
	check("lan", []visit{
		{"192.168.1.5", nil, "B"},
		{"10.0.1.38", nil, "B"},
		{"10.0.1.38", cf, "A"}, // that is the tunnel
		{"127.0.0.1", nil, "A"},
		{"203.0.113.77", nil, "A"},
	})
	check("local", []visit{{"127.0.0.1", nil, "B"}, {"::1", nil, "B"}, {"192.168.1.5", nil, "A"}, {"127.0.0.1", cf, "A"}})
	check("internet", []visit{{"203.0.113.77", nil, "B"}, {"203.0.113.77", cf, "B"}, {"192.168.1.5", nil, "A"}, {"10.0.1.38", cf, "A"}})
	check("tunnel, local", []visit{{"10.0.1.38", cf, "B"}, {"127.0.0.1", nil, "B"}, {"192.168.1.5", nil, "A"}})
}

// With the tunnel's own address given, forwarded-address headers from any other machine on a
// private network no longer pass as a tunnel.
func TestMatchOriginTunnelMustConnectFromItsAddress(t *testing.T) {
	rt := originSite(t, config.Node{Value: "tunnel", TunnelFrom: []string{"10.0.1.0/24"}})
	cf := []string{"CF-Connecting-IP", "203.0.113.9"}
	for _, c := range []struct {
		peer string
		hdr  []string
		want string
	}{
		// the tunnel saying who the visitor is; the same machine without saying so is just the LAN
		{"10.0.1.38", cf, "B"},
		{"10.0.1.38", nil, "A"},
		// other machines writing the header themselves: another private address, a LAN visitor,
		// this machine, the internet
		{"10.0.2.9", cf, "A"},
		{"192.168.1.5", cf, "A"},
		{"127.0.0.1", cf, "A"},
		{"203.0.113.77", cf, "A"},
	} {
		if got := from(rt, c.peer, "/", c.hdr...).Body.String(); got != c.want {
			t.Fatalf("from %s %v: %q, want %q", c.peer, c.hdr, got, c.want)
		}
	}

	// Left empty it is what it was: the headers alone say a tunnel.
	open := originSite(t, config.Node{Value: "tunnel"})
	if got := from(open, "10.0.2.9", "/", cf...).Body.String(); got != "B" {
		t.Fatalf("without addresses any trusted hop with the headers is a tunnel: %q", got)
	}

	// Together with another kind: the address only holds the tunnel kind to account.
	both := originSite(t, config.Node{Value: "tunnel, lan", TunnelFrom: []string{"10.0.1.0/24"}})
	for _, peer := range []string{"192.168.1.5", "10.0.1.38"} {
		if got := from(both, peer, "/").Body.String(); got != "B" {
			t.Fatalf("%s without headers is on the LAN: %q", peer, got)
		}
	}
	if got := from(both, "10.0.1.38", "/", cf...).Body.String(); got != "B" {
		t.Fatalf("the tunnel: %q", got)
	}
	if got := from(both, "10.0.2.9", "/", cf...).Body.String(); got != "A" {
		t.Fatalf("a forged header does not turn into the LAN kind either: %q", got)
	}
}

func TestMatchOriginByConnectionAddress(t *testing.T) {
	rt := originSite(t, config.Node{Value: "address", ConnFrom: []string{"10.0.1.0/24"}})
	cf := []string{"CF-Connecting-IP", "203.0.113.9"}
	for _, c := range []struct {
		peer string
		hdr  []string
		want string
	}{
		{"10.0.1.38", cf, "B"},
		{"10.0.1.38", nil, "B"}, // by the connection, whatever it says
		{"10.0.2.9", cf, "A"},   // another machine on the network, even claiming to be a tunnel
		{"203.0.113.77", nil, "A"},
	} {
		if got := from(rt, c.peer, "/", c.hdr...).Body.String(); got != c.want {
			t.Fatalf("from %s %v: %q, want %q", c.peer, c.hdr, got, c.want)
		}
	}
}

/* ---------------- sticky split ---------------- */

func splitSite(t *testing.T, by string) (*Router, http.Handler) {
	a, _ := who(t, "a", 200)
	b, _ := who(t, "b", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "sp", Kind: config.NodeSplitter, StickyBy: by},
		{ID: "ua", Kind: config.NodeUpstream, Address: a.URL},
		{ID: "ub", Kind: config.NodeUpstream, Address: b.URL},
	}, edge("e1", "router", "sp"), weighted("e2", "sp", "ua", 50), weighted("e3", "sp", "ub", 50)))
	return rt, rt
}

func cookieOf(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if strings.HasPrefix(c.Name, "ayana_s_") {
			return c
		}
	}
	return nil
}

func TestStickyByCookie(t *testing.T) {
	_, h := splitSite(t, "cookie")
	first := from(h, "192.0.2.1", "/")
	c := cookieOf(first)
	if c == nil || !c.HttpOnly || c.MaxAge <= 0 || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("the first visit is given a cookie: %+v", c)
	}
	for i := 0; i < 30; i++ {
		if rec := from(h, "192.0.2.1", "/", "Cookie", c.Name+"="+c.Value); rec.Body.String() != first.Body.String() || cookieOf(rec) != nil {
			t.Fatalf("visit %d moved to another branch or was handed a new cookie", i)
		}
	}
}

func TestStickyCookieCannotBeWrittenByTheVisitor(t *testing.T) {
	_, h := splitSite(t, "cookie")
	c := cookieOf(from(h, "192.0.2.1", "/"))
	name := c.Name
	id, _, _ := strings.Cut(c.Value, ".")
	other := map[string]string{"e2": "e3", "e3": "e2"}[id]
	forged := []string{
		other + "." + strings.Repeat("0", 32), // a branch of their choosing, no signature
		other,                                 // no signature at all
		id + "." + strings.Repeat("a", 32),    // right branch, invented signature
		c.Value + "0",                         // a good one, changed
		"." + strings.Split(c.Value, ".")[1],  // no branch
	}
	for _, v := range forged {
		rec := from(h, "192.0.2.1", "/", "Cookie", name+"="+v)
		if cookieOf(rec) == nil {
			t.Fatalf("a cookie that does not check out must be ignored and replaced: %q", v)
		}
	}
	// Over many tries, forging a branch never beats chance: both branches still turn up.
	seen := map[string]bool{}
	for i := 0; i < 200; i++ {
		seen[from(h, "192.0.2.1", "/", "Cookie", name+"="+other+"."+strings.Repeat("0", 32)).Body.String()] = true
	}
	if len(seen) != 2 {
		t.Fatalf("a forged cookie must not pick the branch: %v", seen)
	}
}

func TestStickyCookieIsNotPassedOnAndFollowsTheSite(t *testing.T) {
	a, aSeen := who(t, "a", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "sp", Kind: config.NodeSplitter, StickyBy: "cookie"},
		{ID: "ua", Kind: config.NodeUpstream, Address: a.URL},
	}, edge("e1", "router", "sp"), weighted("e2", "sp", "ua", 100)))
	c := cookieOf(from(rt, "192.0.2.1", "/"))
	from(rt, "192.0.2.1", "/", "Cookie", "theme=dark; "+c.Name+"="+c.Value)
	got := aSeen.Load().(http.Header).Get("Cookie")
	if strings.Contains(got, "ayana_s_") || !strings.Contains(got, "theme=dark") {
		t.Fatalf("the service sees the visitor's cookies, not ours: %q", got)
	}
}

func TestStickyByAddress(t *testing.T) {
	_, h := splitSite(t, "ip")
	first := from(h, "192.0.2.1", "/").Body.String()
	for i := 0; i < 30; i++ {
		// Nothing the visitor sends moves them: not a cookie, not a forwarding header from a stranger.
		rec := from(h, "192.0.2.1", "/", "X-Forwarded-For", "10.9.9."+string(rune('1'+i%9)), "Cookie", "ayana_s_x=e3.00")
		if rec.Body.String() != first {
			t.Fatalf("visit %d changed branch", i)
		}
	}
	seen := map[string]bool{}
	for i := 1; i < 60; i++ {
		seen[from(h, "192.0.2."+itoa(i), "/").Body.String()] = true
	}
	if len(seen) != 2 {
		t.Fatalf("different addresses spread over both: %v", seen)
	}
}

func itoa(i int) string { return strconv.Itoa(i) }

func TestBalanceStickyIgnoresWhatTheVisitorSends(t *testing.T) {
	a, _ := who(t, "a", 200)
	b, _ := who(t, "b", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "bal", Kind: config.NodeBalance, Balance: config.BalanceSticky},
		{ID: "ua", Kind: config.NodeUpstream, Address: a.URL},
		{ID: "ub", Kind: config.NodeUpstream, Address: b.URL},
	}, edge("e1", "router", "bal"), edge("e2", "bal", "ua"), edge("e3", "bal", "ub")))
	first := from(rt, "192.0.2.1", "/").Body.String()
	for i := 0; i < 20; i++ {
		rec := from(rt, "192.0.2.1", "/", "X-Forwarded-For", "10.0.0."+itoa(i), "X-Real-IP", "10.1.1."+itoa(i), "CF-Connecting-IP", "10.2.2."+itoa(i), "Cookie", "sticky="+itoa(i))
		if rec.Body.String() != first {
			t.Fatalf("a header or cookie from a visitor moved them: %d", i)
		}
	}
}

/* ---------------- CORS, size, gzip ---------------- */

func TestCORS(t *testing.T) {
	app, seen := who(t, "app", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "c", Kind: config.NodeCORS, CORSOrigins: []string{"https://app.example.com", "https://*.partner.dev"}, CORSCredentials: true},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
	}, edge("e1", "router", "c"), edge("e2", "c", "u")))

	pre := httptest.NewRequest("OPTIONS", "http://shop.example.com/api", nil)
	pre.Header.Set("Origin", "https://app.example.com")
	pre.Header.Set("Access-Control-Request-Method", "PUT")
	pre.Header.Set("Access-Control-Request-Headers", "x-token")
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, pre)
	h := rec.Header()
	if rec.Code != 204 || h.Get("Access-Control-Allow-Origin") != "https://app.example.com" || h.Get("Access-Control-Allow-Credentials") != "true" ||
		h.Get("Access-Control-Allow-Headers") != "x-token" || !strings.Contains(h.Get("Access-Control-Allow-Methods"), "PUT") {
		t.Fatalf("preflight: %d %v", rec.Code, h)
	}
	if seen.Load() != nil {
		t.Fatal("the service never sees the preflight")
	}

	if ok := from(rt, "192.0.2.1", "/api", "Origin", "https://eu.partner.dev"); ok.Header().Get("Access-Control-Allow-Origin") != "https://eu.partner.dev" || !strings.Contains(ok.Header().Get("Vary"), "Origin") {
		t.Fatalf("a wildcard subdomain: %v", ok.Header())
	}
	for _, bad := range []string{"https://evil.com", "http://app.example.com", "https://app.example.com.evil.com", "https://x.partner.dev.evil.com", "https://a@evil.com/.partner.dev", "https://partner.dev"} {
		if got := from(rt, "192.0.2.1", "/api", "Origin", bad).Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("%s must not be allowed, got %q", bad, got)
		}
	}
}

func TestBodyLimit(t *testing.T) {
	app, _ := who(t, "app", 200)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "l", Kind: config.NodeBodyLimit, MaxBodyKB: 1},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
	}, edge("e1", "router", "l"), edge("e2", "l", "u")))
	post := func(n int) int {
		r := httptest.NewRequest("POST", "http://shop.example.com/up", bytes.NewReader(make([]byte, n)))
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, r)
		return rec.Code
	}
	if post(1024) != 200 || post(1025) != http.StatusRequestEntityTooLarge {
		t.Fatal("1 KB passes, one byte more is turned away")
	}
}

func TestCompress(t *testing.T) {
	big := strings.Repeat(`{"name":"widget","price":10}`, 100)
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return
		}
		switch r.URL.Path {
		case "/img":
			w.Header().Set("Content-Type", "image/png")
		case "/small":
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"a":1}`)
			return
		case "/own":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "br")
		default:
			w.Header().Set("Content-Type", "application/json")
		}
		io.WriteString(w, big)
	}))
	t.Cleanup(app.Close)
	rt, _ := setup(t, graph([]config.Node{
		{ID: "z", Kind: config.NodeCompress},
		{ID: "u", Kind: config.NodeUpstream, Address: app.URL},
	}, edge("e1", "router", "z"), edge("e2", "z", "u")))

	rec := from(rt, "192.0.2.1", "/data", "Accept-Encoding", "gzip, br")
	if rec.Header().Get("Content-Encoding") != "gzip" || !strings.Contains(rec.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatalf("a big JSON answer is gzipped: %v", rec.Header())
	}
	zr, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatal(err)
	}
	if body, _ := io.ReadAll(zr); string(body) != big {
		t.Fatal("the gzip holds the answer")
	}
	for _, c := range []struct{ path, ae string }{{"/data", ""}, {"/data", "gzip;q=0"}, {"/img", "gzip"}, {"/own", "gzip"}, {"/small", "gzip"}} {
		if from(rt, "192.0.2.1", c.path, "Accept-Encoding", c.ae).Header().Get("Content-Encoding") == "gzip" {
			t.Fatalf("%+v must not be gzipped", c)
		}
	}
}
