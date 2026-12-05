package router

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"ayana/pkg/config"
)

const sqli = "/products?id=1%27%20OR%20%271%27%3D%271"

func wafSite(url, mode string) config.Domain {
	d := config.Domain{ID: "shop", Host: "shop.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: url}},
		Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
	}}
	d.Defaults()
	d.Pipeline.WAF.Enabled, d.Pipeline.WAF.Mode = true, mode
	return d
}

func browser(rt http.Handler, path, ip string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "http://shop.example.com"+path, nil)
	r.RemoteAddr = ip + ":40000"
	r.Header.Set("User-Agent", "Mozilla/5.0")
	r.Header.Set("Accept", "text/html")
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, r)
	return rec
}

func TestFirewallBlocks(t *testing.T) {
	var hits atomic.Int64
	b := backend(t, "abc", 200, &hits)
	rt, hub := setup(t, wafSite(b.URL, "prevention"))

	if rec := browser(rt, sqli, "198.51.100.7"); rec.Code != 403 {
		t.Fatalf("SQL injection must be blocked, got %d %s", rec.Code, rec.Body.String())
	}
	if hits.Load() != 0 {
		t.Fatal("a blocked request must never reach the service")
	}
	ev := hub.WAFEvents("shop", 10)
	if len(ev) != 1 || ev[0].Action != "blocked" || ev[0].Category != "SQLi" || ev[0].ClientIP != "198.51.100.7" || ev[0].Path != "/products" || ev[0].Payload == "" {
		t.Fatalf("event: %+v", ev)
	}
	if r := hub.Recent("shop", 1)[0]; r.Blocked != "waf" || r.Status != 403 {
		t.Fatalf("record: %+v", r)
	}
	if c := hub.WAFCounts("shop"); c.Blocked != 1 || c.ByCategory["SQLi"] != 1 || c.Hourly[23] != 1 {
		t.Fatalf("counts: %+v", c)
	}

	if rec := browser(rt, "/products?id=42", "198.51.100.7"); rec.Code != 200 || hits.Load() != 1 {
		t.Fatalf("a clean request must pass: %d", rec.Code)
	}
}

func TestFirewallWatches(t *testing.T) {
	var hits atomic.Int64
	b := backend(t, "abc", 200, &hits)
	rt, hub := setup(t, wafSite(b.URL, "detection"))
	if rec := browser(rt, sqli, "198.51.100.7"); rec.Code != 200 || hits.Load() != 1 {
		t.Fatalf("watching must let it through: %d", rec.Code)
	}
	if ev := hub.WAFEvents("shop", 10); len(ev) != 1 || ev[0].Action != "logged" {
		t.Fatalf("watching must record what it saw: %+v", ev)
	}
}

func TestFirewallSkipsAlwaysAllowed(t *testing.T) {
	b := backend(t, "abc", 200, nil)
	d := wafSite(b.URL, "prevention")
	d.Pipeline.GeoIP.AllowIP = []string{"10.0.0.0/8"}
	rt, hub := setup(t, d)
	if rec := browser(rt, sqli, "10.1.2.3"); rec.Code != 200 {
		t.Fatalf("the always-allow list skips the firewall: %d", rec.Code)
	}
	if len(hub.WAFEvents("shop", 10)) != 0 {
		t.Fatal("no event for an always-allowed address")
	}
}

func TestFirewallSurvivesRouteChanges(t *testing.T) {
	b := backend(t, "abc", 200, nil)
	d := wafSite(b.URL, "prevention")
	rt, _ := setup(t, d)
	fw := func() any { return rt.table.Load().hosts["shop.example.com"].root.fw }
	before := fw()
	if before == nil {
		t.Fatal("the firewall step must be in front of the routes")
	}
	d.Routes.Nodes[1].Address = b.URL + "/v2"
	rt.Swap([]config.Domain{d}, nil)
	if after := fw(); after != before {
		t.Fatal("changing routes must reuse the compiled rules")
	}
}
