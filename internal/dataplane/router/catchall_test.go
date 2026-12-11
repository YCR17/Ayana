package router

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ayana/internal/dataplane/upstream"
	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

// "Other sites" takes the hosts no site answers on, after exact and wildcard addresses.
func TestOtherSites(t *testing.T) {
	named := backend(t, "named", 200, nil)
	wild := backend(t, "wild", 200, nil)
	rest := backend(t, "rest", 200, nil)
	route := func(id, host, to string) config.Domain {
		d := config.Domain{ID: id, Host: host, Cert: config.Cert{Mode: "none"}, Routes: config.RouteGraph{
			Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: to}},
			Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
		}}
		d.Defaults()
		return d
	}
	pool := upstream.NewPool()
	defer pool.Close()
	hub := telemetry.New(50)
	rt := New(pool, hub)
	sites := []config.Domain{
		route("rest", config.AnyHost, rest.URL),
		route("n", "shop.example.com", named.URL),
		route("w", "*.preview.example.com", wild.URL),
	}
	rt.Swap(sites, nil)

	for host, want := range map[string]string{
		"shop.example.com":         "named",
		"shop.example.com:8443":    "named",
		"pr-1.preview.example.com": "wild",
		"preview.example.com":      "rest",
		"stranger.example.org":     "rest",
		"203.0.113.10":             "rest",
	} {
		if got := get(rt, host, "/").Header().Get("X-Backend"); got != want {
			t.Errorf("%s: served by %q, want %q", host, got, want)
		}
	}
	if len(hub.Recent("rest", 10)) != 3 {
		t.Errorf("its requests are recorded under it: %+v", hub.Recent("rest", 10))
	}

	// A tunnel rewriting Host to localhost is still warned about, though it is answered.
	r := httptest.NewRequest("GET", "http://localhost:8080/", nil)
	r.RemoteAddr = "127.0.0.1:50001"
	r.Header.Set("CF-Connecting-IP", "36.68.201.4")
	rt.ServeHTTP(httptest.NewRecorder(), r)
	if rt.Misrouted()["localhost:8080"] != 1 {
		t.Errorf("misrouted: %v", rt.Misrouted())
	}

	// With no way on, the host is as unknown as it was without it: never a "Coming soon" page.
	refused := func(what string, change func(*config.Domain)) {
		d := route("rest", config.AnyHost, rest.URL)
		change(&d)
		rt.Swap([]config.Domain{d}, nil)
		rec := get(rt, "stranger.example.org", "/")
		if rec.Code != http.StatusMisdirectedRequest || !strings.Contains(rec.Body.String(), "unknown_host") {
			t.Errorf("%s: %d %s", what, rec.Code, rec.Body.String())
		}
	}
	refused("no route yet", func(d *config.Domain) { d.Routes.Edges = nil })
	refused("cable removed", func(d *config.Domain) {
		d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "h", Kind: config.NodeHeaders})
		d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "f", From: "h", To: "router"})
		d.Routes.Unplugged = true
	})
	refused("only a match off the router, not matching", func(d *config.Domain) {
		d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "m", Kind: config.NodeMatch, MatchOn: "path", Value: "/only"})
		d.Routes.Edges = []config.Edge{{ID: "a", From: "router", To: "m"}, {ID: "b", From: "m", To: "u"}}
	})
}
