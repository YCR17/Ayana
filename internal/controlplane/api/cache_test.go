package api

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"ayana/pkg/config"
)

func TestCacheStatsAndPurge(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") }))
	defer backend.Close()
	e := newEnv(t, "")
	d := config.Domain{Host: "shop.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: backend.URL}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
	}}
	d.Defaults()
	d.Pipeline.Cache.Enabled = true
	if rec, _ := e.do("POST", "/v1/domains", d); rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	for range 3 {
		hit(e.router, "shop.example.com")
	}
	_, st := e.do("GET", "/v1/domains/shop-example-com/cache", nil)
	if st["entries"] != 1.0 || st["hits"] != 2.0 || st["misses"] != 1.0 || st["bytes"] != 2.0 {
		t.Fatalf("stats: %v", st)
	}
	_, out := e.do("POST", "/v1/domains/shop-example-com/cache/purge", map[string]string{"prefix": ""})
	if out["purged"] != 1.0 {
		t.Fatalf("purge: %v", out)
	}
	if rec, _ := e.do("POST", "/v1/domains/shop-example-com/cache/purge", map[string]string{"prefix": "api"}); rec.Code != 422 {
		t.Fatalf("a prefix must start with /: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/domains/nope/cache", nil); rec.Code != 404 {
		t.Fatalf("unknown site: %d", rec.Code)
	}

	// Settings are validated.
	d.Pipeline.Cache.Paths = []string{"api"}
	if rec, _ := e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": d}); rec.Code != 422 {
		t.Fatalf("bad cache path: %d", rec.Code)
	}
}

func TestUIState(t *testing.T) {
	e := newEnv(t, "")
	if rec, _ := e.do("GET", "/v1/ui/topology", nil); rec.Code != 404 {
		t.Fatalf("nothing stored yet: %d", rec.Code)
	}
	put := func(key string, body []byte) int {
		r := httptest.NewRequest("PUT", "/v1/ui/"+key, bytes.NewReader(body))
		rec := httptest.NewRecorder()
		e.api.ServeHTTP(rec, r)
		return rec.Code
	}
	layout := []byte(`{"positions":{"site:shop":{"x":10,"y":20}}}`)
	if code := put("topology", layout); code != 204 {
		t.Fatalf("put: %d", code)
	}
	rec, _ := e.do("GET", "/v1/ui/topology", nil)
	if rec.Code != 200 || rec.Body.String() != string(layout) {
		t.Fatalf("get: %d %s", rec.Code, rec.Body.String())
	}
	if code := put("Topology!", layout); code != 400 {
		t.Fatalf("bad key: %d", code)
	}
	if code := put("topology", []byte("not json")); code != 400 {
		t.Fatalf("bad body: %d", code)
	}
	if code := put("topology", bytes.Repeat([]byte(" "), 600<<10)); code != 413 {
		t.Fatalf("too big: %d", code)
	}
	// Layout is not configuration: the edge timeline does not move.
	before, _ := e.store.ListEdgeSnapshots(t.Context(), 10)
	put("topology", []byte(`{}`))
	after, _ := e.store.ListEdgeSnapshots(t.Context(), 10)
	if len(after) != len(before) {
		t.Fatal("layout writes must not add timeline points")
	}
}
