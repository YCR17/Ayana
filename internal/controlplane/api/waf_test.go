package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

func browse(h http.Handler, url string) int {
	r := httptest.NewRequest("GET", url, nil)
	r.RemoteAddr = "198.51.100.7:40000"
	r.Header.Set("User-Agent", "Mozilla/5.0")
	r.Header.Set("Accept", "text/html")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec.Code
}

func TestFirewallEventsAndAllowForThisEndpoint(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") }))
	defer backend.Close()
	e := newEnv(t, "")

	d := config.Domain{Host: "shop.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: backend.URL}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
	}}
	d.Defaults()
	d.Pipeline.WAF.Enabled, d.Pipeline.WAF.Mode = true, "prevention"
	if rec, _ := e.do("POST", "/v1/domains", d); rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}

	attack := "http://shop.example.com/products?id=1%27%20OR%20%271%27%3D%271"
	if code := browse(e.router, attack); code != 403 {
		t.Fatalf("want 403, got %d", code)
	}

	rec, _ := e.do("GET", "/v1/domains/shop-example-com/waf/events", nil)
	var got struct {
		Events []telemetry.WAFEvent `json:"events"`
		Counts telemetry.WAFCounts  `json:"counts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || len(got.Events) != 1 || got.Counts.Blocked != 1 {
		t.Fatalf("events: %d %s", rec.Code, rec.Body.String())
	}
	ev := got.Events[0]
	if ev.Path != "/products" || len(ev.Rules) == 0 {
		t.Fatalf("event: %+v", ev)
	}

	// The site list carries the counts too.
	rec, _ = e.do("GET", "/v1/domains/shop-example-com", nil)
	var view struct {
		WAF telemetry.WAFCounts `json:"waf"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &view)
	if view.WAF.Blocked != 1 {
		t.Fatalf("site view counts: %s", rec.Body.String())
	}

	// Allow every rule that fired, for /products only.
	for _, id := range ev.Rules {
		if rec, _ := e.do("POST", "/v1/domains/shop-example-com/waf/exclusions", config.WAFExclusion{RuleID: id, Path: ev.Path}); rec.Code != 200 {
			t.Fatalf("exclusion: %d %s", rec.Code, rec.Body.String())
		}
	}
	if code := browse(e.router, attack); code != 200 {
		t.Fatalf("after allowing, /products must pass: %d", code)
	}
	if code := browse(e.router, "http://shop.example.com/search?q=1%27%20OR%20%271%27%3D%271"); code != 403 {
		t.Fatalf("other paths stay protected: %d", code)
	}

	// A path that could smuggle directives is refused.
	if rec, _ := e.do("POST", "/v1/domains/shop-example-com/waf/exclusions", config.WAFExclusion{RuleID: "942100", Path: `/x" "id:1`}); rec.Code != 422 {
		t.Fatalf("bad path: %d", rec.Code)
	}
}
