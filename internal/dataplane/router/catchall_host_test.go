package router

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"ayana/internal/dataplane/upstream"
	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

// A service behind "Other sites" learns which host the visitor asked for.
func TestOtherSitesTellsTheServiceTheHost(t *testing.T) {
	var host, forwarded string
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			host, forwarded = r.Host, r.Header.Get("X-Forwarded-Host")
		}
	}))
	defer app.Close()

	d := config.Domain{ID: "other-sites", Host: config.AnyHost, Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, ServiceID: "app"}},
		Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
	}}
	d.Defaults()
	pool := upstream.NewPool()
	defer pool.Close()
	rt := New(pool, telemetry.New(10))

	rt.Swap([]config.Domain{d}, []config.Service{svc("app", app.URL)})
	get(rt, "toko-budi.example.com", "/")
	if host != "toko-budi.example.com" || forwarded != "toko-budi.example.com" {
		t.Fatalf("service saw Host=%q X-Forwarded-Host=%q", host, forwarded)
	}

	// A Host header set on the service replaces Host; the visitor's stays in X-Forwarded-Host.
	fixed := svc("app", app.URL)
	fixed.HostHeader = "app.internal"
	rt.Swap([]config.Domain{d}, []config.Service{fixed})
	get(rt, "toko-budi.example.com", "/")
	if host != "app.internal" || forwarded != "toko-budi.example.com" {
		t.Fatalf("with a Host header: Host=%q X-Forwarded-Host=%q", host, forwarded)
	}
}
