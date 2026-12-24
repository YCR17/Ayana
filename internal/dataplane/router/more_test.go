package router

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"ayana/pkg/config"
)

// one builds a site whose only step before the service is step.
func one(t *testing.T, step config.Node, h http.HandlerFunc) *Router {
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	step.ID = "st"
	rt, _ := setup(t, graph([]config.Node{step, {ID: "u", Kind: config.NodeUpstream, Address: s.URL}},
		edge("e1", "router", "st"), edge("e2", "st", "u")))
	return rt
}

func ok(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) }

func TestAllowOnly(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeAllow, AllowIPs: []string{"192.0.2.0/24"}}, ok)
	if rec := from(rt, "192.0.2.7", "/"); rec.Code != 200 {
		t.Fatalf("a listed address gets in: %d", rec.Code)
	}
	if rec := from(rt, "198.51.100.1", "/"); rec.Code != http.StatusForbidden {
		t.Fatalf("any other is turned away: %d", rec.Code)
	}
}

func TestQueryStep(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeQuery, RemoveQuery: []string{"utm_*", "x"}, SetQuery: map[string]string{"v": "2"}},
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(r.URL.RawQuery)) })
	if got := from(rt, "192.0.2.1", "/?utm_source=a&utm_medium=b&x=1&keep=y&v=1").Body.String(); got != "keep=y&v=2" {
		t.Fatalf("query: %q", got)
	}
}
