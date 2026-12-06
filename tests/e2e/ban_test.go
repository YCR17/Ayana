package e2e

import (
	"net/http"
	"strings"
	"testing"

	"ayana/pkg/config"
)

// A ban in the middle of a route: ordinary visitors go on to A, whoever asks for a decoy path
// is sent down the caught cable to B, and stays there until let off from the API.
func TestBanSendsWhoIsCaughtToItsOwnService(t *testing.T) {
	e := newEdge(t)
	e.route(
		[]config.Node{{ID: "ban", Kind: config.NodeBan}, e.up("a", "A"), e.up("b", "B")},
		[]config.Edge{cable("e1", "router", "ban"), cable("e2", "ban", "a"), {ID: "e3", From: "ban", To: "b", Branch: config.BranchCaught}},
	)
	if r := e.send(req{Path: "/shop"}); r.From != "A" {
		t.Fatalf("an ordinary visit goes to A, got %q", r.From)
	}
	if r := e.send(req{Path: "/.env"}); r.From != "B" {
		t.Fatalf("a decoy goes down the caught cable to B, got %q (%d)", r.From, r.Status)
	}
	if r := e.send(req{Path: "/shop"}); r.From != "B" {
		t.Fatalf("banned: the same visitor keeps going to B, got %q", r.From)
	}
	if r := e.send(req{Path: "/shop", Header: map[string]string{"X-Ayana-Caught": "no"}}); r.From != "B" {
		t.Fatalf("still banned whatever it sends, got %q", r.From)
	}

	var list []struct {
		Node string `json:"node"`
		IP   string `json:"ip"`
	}
	e.apiJSON("GET", "/v1/domains/"+e.site.ID+"/bans", nil, 200, &list)
	if len(list) != 1 || list[0].Node != "ban" {
		t.Fatalf("the list: %+v", list)
	}
	if code, raw := e.apiCall("DELETE", "/v1/domains/"+e.site.ID+"/bans/ban?ip="+list[0].IP, nil); code != 204 {
		t.Fatalf("let off: %d %s", code, raw)
	}
	if r := e.send(req{Path: "/shop"}); r.From != "A" {
		t.Fatalf("let off: back to A, got %q", r.From)
	}
}

// A caught cable only means something on a ban: the edge refuses the route otherwise.
func TestCaughtCableOnlyFromABan(t *testing.T) {
	e := newEdge(t)
	code, raw := e.tryRoute(
		[]config.Node{{ID: "bal", Kind: config.NodeBalance}, e.up("a", "A"), e.up("b", "B")},
		[]config.Edge{cable("e1", "router", "bal"), cable("e2", "bal", "a"), {ID: "e3", From: "bal", To: "b", Branch: config.BranchCaught}},
	)
	if code != http.StatusUnprocessableEntity || !strings.Contains(string(raw), "caught") {
		t.Fatalf("want a refusal that names the caught cable, got %d %s", code, raw)
	}
}

// A sticky split by cookie: the browser that was put on a branch stays there, and a cookie it
// writes itself does nothing.
func TestStickySplitByCookie(t *testing.T) {
	e := newEdge(t)
	w50 := 50
	e.route(
		[]config.Node{{ID: "sp", Kind: config.NodeSplitter, StickyBy: "cookie"}, e.up("a", "A"), e.up("b", "B")},
		[]config.Edge{cable("e1", "router", "sp"), {ID: "e2", From: "sp", To: "a", Weight: &w50}, {ID: "e3", From: "sp", To: "b", Weight: &w50}},
	)
	first := e.send(req{Path: "/"})
	var cookie string
	for _, c := range first.Header.Values("Set-Cookie") {
		if strings.HasPrefix(c, "ayana_s_") {
			cookie, _, _ = strings.Cut(c, ";")
		}
	}
	if cookie == "" {
		t.Fatalf("the first visit gets a cookie: %v", first.Header)
	}
	for i := 0; i < 20; i++ {
		if r := e.send(req{Path: "/", Header: map[string]string{"Cookie": cookie}}); r.From != first.From {
			t.Fatalf("visit %d moved from %s to %s", i, first.From, r.From)
		}
	}
	name, _, _ := strings.Cut(cookie, "=")
	seen := map[string]bool{}
	for _, r := range e.many(60, 6, func(int) req {
		return req{Path: "/", Header: map[string]string{"Cookie": name + "=e3." + strings.Repeat("0", 32)}}
	}) {
		seen[r.From] = true
	}
	if len(seen) != 2 {
		t.Fatalf("a cookie the visitor wrote can't choose the branch: %v", seen)
	}
}

// Size limit, gzip and CORS, in one route, in front of the router.
func TestLimitCompressAndCORS(t *testing.T) {
	e := newEdge(t)
	e.route(
		[]config.Node{
			{ID: "cors", Kind: config.NodeCORS, CORSOrigins: []string{"https://app.example.com"}},
			{ID: "lim", Kind: config.NodeBodyLimit, MaxBodyKB: 1},
			{ID: "z", Kind: config.NodeCompress},
			e.up("a", "A"),
		},
		[]config.Edge{cable("e1", "router", "cors"), cable("e2", "cors", "lim"), cable("e3", "lim", "z"), cable("e4", "z", "a")},
	)
	if r := e.send(req{Method: "POST", Path: "/up", Body: strings.Repeat("x", 100)}); r.Status != 200 || r.From != "A" {
		t.Fatalf("a small upload goes through: %d from %q", r.Status, r.From)
	}
	e.resetBackends()
	if r := e.send(req{Method: "POST", Path: "/up", Body: strings.Repeat("x", 4096)}); r.Status != http.StatusRequestEntityTooLarge || len(r.Got) != 0 {
		t.Fatalf("a big one is turned away before the service: %d, service saw %d", r.Status, len(r.Got))
	}

	pre := e.send(req{Method: "OPTIONS", Path: "/api", Header: map[string]string{"Origin": "https://app.example.com", "Access-Control-Request-Method": "POST"}})
	if pre.Status != http.StatusNoContent || pre.Header.Get("Access-Control-Allow-Origin") != "https://app.example.com" || len(pre.Got) != 0 {
		t.Fatalf("the preflight is answered by the edge: %d %v", pre.Status, pre.Header)
	}
	got := e.send(req{Path: "/api", Header: map[string]string{"Origin": "https://app.example.com"}})
	if got.Header.Get("Access-Control-Allow-Origin") != "https://app.example.com" {
		t.Fatalf("the answer carries the CORS header: %v", got.Header)
	}
	if bad := e.send(req{Path: "/api", Header: map[string]string{"Origin": "https://evil.example"}}); bad.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("another origin gets none: %v", bad.Header)
	}
}
