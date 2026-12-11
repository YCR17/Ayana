package api

import (
	"strings"
	"testing"

	"ayana/pkg/config"
)

// "Other sites" is a site with host "*": added like one, only once, with nothing to certify.
func TestOtherSitesOverTheAPI(t *testing.T) {
	e := newEnv(t, "")

	rec, d := e.do("POST", "/v1/domains", map[string]any{"host": "*"})
	if rec.Code != 201 || d["id"] != "other-sites" {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "stranger.example.org"); !strings.Contains(got, "unknown_host") {
		t.Fatalf("with no route it takes nothing: %q", got)
	}
	if rec, _ := e.do("POST", "/v1/domains", map[string]any{"host": "*"}); rec.Code != 409 || !strings.Contains(rec.Body.String(), "Other sites") {
		t.Fatalf("a second one: %d %s", rec.Code, rec.Body.String())
	}

	mock := config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "m", Kind: config.NodeMock, MockStatus: 200, MockType: "text/plain", MockBody: "caught"}},
		Edges: []config.Edge{{ID: "e", From: "router", To: "m"}},
	}
	rec, _ = e.do("PUT", "/v1/domains/other-sites", map[string]any{"config": config.Domain{Host: "*", Routes: mock}})
	if rec.Code != 200 {
		t.Fatalf("route it: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "stranger.example.org"); got != "caught" {
		t.Fatalf("routed: %q", got)
	}

	// The dashboard's test request reaches it by a name no site can have.
	rec, _ = e.do("POST", "/v1/domains/other-sites/trace", map[string]any{"path": "/"})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "caught") {
		t.Fatalf("trace: %d %s", rec.Code, rec.Body.String())
	}

	// No name, so no certificate, no aliases and no HTTPS step.
	https := mock
	https.Nodes = append([]config.Node{{ID: "https", Kind: config.NodeHTTPS}}, mock.Nodes...)
	https.Edges = append([]config.Edge{{ID: "f", From: "https", To: "router"}}, mock.Edges...)
	for what, bad := range map[string]config.Domain{
		"certificate": {Host: "*", Routes: mock, Cert: config.Cert{Mode: "auto"}},
		"aliases":     {Host: "*", Routes: mock, Aliases: []string{"shop.example.com"}},
		"https step":  {Host: "*", Routes: https},
	} {
		if rec, _ := e.do("PUT", "/v1/domains/other-sites", map[string]any{"config": bad}); rec.Code != 422 {
			t.Errorf("%s: %d %s", what, rec.Code, rec.Body.String())
		}
	}
}
