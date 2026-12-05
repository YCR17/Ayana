package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"ayana/pkg/config"
)

func TestTraceAndCablePath(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "hello from "+r.Header.Get("Ayana-Test"))
	}))
	defer backend.Close()
	e := newEnv(t, "")

	d := config.Domain{Host: "shop.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: backend.URL}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
	}}
	d.Defaults()
	rec, created := e.do("POST", "/v1/domains", d)
	if rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	id := created["id"].(string)

	// A real request through the edge: the answer, and the cables it took.
	_, tr := e.do("POST", "/v1/domains/"+id+"/trace", map[string]any{"method": "GET", "path": "/cart", "headers": map[string]string{"X-Dev-Route": "budi"}})
	edges, _ := tr["edges"].([]any)
	if tr["status"].(float64) != 200 || tr["body"] != "hello from dashboard" || len(edges) != 1 || edges[0] != "e1" || tr["ray_id"] == "" {
		t.Fatalf("trace: %v", tr)
	}

	// The same request, by its ray ID, carries its path; and it is listed on that cable.
	_, got := e.do("GET", "/v1/requests/"+tr["ray_id"].(string), nil)
	if p, _ := got["edges"].([]any); len(p) != 1 || p[0] != "e1" {
		t.Fatalf("request path: %v", got)
	}
	r := httptest.NewRequest("GET", "/v1/domains/"+id+"/edges/e1/requests", nil)
	w := httptest.NewRecorder()
	e.api.ServeHTTP(w, r)
	if w.Code != 200 || !contains(w.Body.String(), tr["ray_id"].(string)) {
		t.Fatalf("through e1: %d %s", w.Code, w.Body.String())
	}

	// A test of an unknown site is a 404, not a request to nowhere.
	if rec, _ := e.do("POST", "/v1/domains/nope/trace", map[string]any{"path": "/"}); rec.Code != 404 {
		t.Fatalf("unknown site: %d", rec.Code)
	}

	// The hour of history answers with 60 minutes.
	_, h := e.do("GET", "/v1/history/traffic", nil)
	if m, _ := h["minutes"].([]any); len(m) != 60 {
		t.Fatalf("history: %v", h)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
