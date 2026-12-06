package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ayana/pkg/config"
)

func TestBansListAndUnban(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") }))
	defer backend.Close()
	e := newEnv(t, "")
	d := config.Domain{Host: "shop.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "ban", Kind: config.NodeBan}, {ID: "u", Kind: config.NodeUpstream, Address: backend.URL}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "ban"}, {ID: "e2", From: "ban", To: "u"}},
	}}
	d.Defaults()
	if rec, _ := e.do("POST", "/v1/domains", d); rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}

	r := httptest.NewRequest("GET", "http://shop.example.com/.env", nil)
	r.RemoteAddr = "203.0.113.5:1000"
	e.router.ServeHTTP(httptest.NewRecorder(), r)

	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, httptest.NewRequest("GET", "/v1/domains/shop-example-com/bans", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ip":"203.0.113.5"`) || !strings.Contains(rec.Body.String(), `"node":"ban"`) {
		t.Fatalf("list: %d %s", rec.Code, rec.Body.String())
	}

	del := func(path string) int {
		rec := httptest.NewRecorder()
		e.api.ServeHTTP(rec, httptest.NewRequest("DELETE", path, nil))
		return rec.Code
	}
	if c := del("/v1/domains/shop-example-com/bans/ban"); c != 422 {
		t.Fatalf("an address is needed: %d", c)
	}
	if c := del("/v1/domains/shop-example-com/bans/ban?ip=not-an-ip"); c != 422 {
		t.Fatalf("a real address is needed: %d", c)
	}
	if c := del("/v1/domains/shop-example-com/bans/ban?ip=203.0.113.99"); c != 404 {
		t.Fatalf("not banned: %d", c)
	}
	if c := del("/v1/domains/shop-example-com/bans/ban?ip=203.0.113.5"); c != 204 {
		t.Fatalf("unban: %d", c)
	}
	if c := del("/v1/domains/nope/bans/ban?ip=203.0.113.5"); c != 404 {
		t.Fatalf("unknown site: %d", c)
	}
}
