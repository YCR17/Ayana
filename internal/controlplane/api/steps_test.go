package api

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"ayana/pkg/config"
)

// A login step's password goes in once: stored as a hash, never sent back, kept when the
// dashboard saves the site again without it.
func TestLoginStepKeepsItsPasswordOnTheEdge(t *testing.T) {
	e := newEnv(t, "")
	d := config.Domain{Host: "ops.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{
			{ID: "router", Kind: config.NodeRouter},
			{ID: "in", Kind: config.NodeLogin, LoginUser: "ops", LoginPassword: "open-sesame"},
			{ID: "m", Kind: config.NodeMock, MockStatus: 200, MockBody: "hi"},
		},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "in"}, {ID: "e2", From: "in", To: "m"}},
	}}
	rec, created := e.do("POST", "/v1/domains", d)
	if rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "open-sesame") || strings.Contains(rec.Body.String(), "$2a$") || !strings.Contains(rec.Body.String(), `"has_login":true`) {
		t.Fatalf("the answer should say a password is set, without it or its hash: %s", rec.Body.String())
	}
	id := created["id"].(string)
	stored, err := e.store.GetDomain(context.Background(), id)
	if err != nil || !strings.HasPrefix(stored.Routes.Nodes[1].LoginHash, "$2a$") || stored.Routes.Nodes[1].LoginPassword != "" {
		t.Fatalf("stored: %+v %v", stored.Routes.Nodes[1], err)
	}

	// Saved again as the dashboard has it: no password, no hash. The hash stays.
	var view config.Domain
	_ = json.Unmarshal(rec.Body.Bytes(), &view)
	view.Routes.Nodes[2].MockBody = "hello"
	if rec, _ := e.do("PUT", "/v1/domains/"+id, map[string]any{"config": view, "summary": "edit"}); rec.Code != 200 {
		t.Fatalf("apply: %d %s", rec.Code, rec.Body.String())
	}
	again, _ := e.store.GetDomain(context.Background(), id)
	if again.Routes.Nodes[1].LoginHash != stored.Routes.Nodes[1].LoginHash {
		t.Fatal("saving without a new password should keep the hash")
	}

	// A login step with no password at all is refused.
	bad := config.Domain{Host: "nopw.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "in", Kind: config.NodeLogin, LoginUser: "ops"}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "in"}},
	}}
	if rec, _ := e.do("POST", "/v1/domains", bad); rec.Code != 422 || !strings.Contains(rec.Body.String(), "set a password") {
		t.Fatalf("no password: %d %s", rec.Code, rec.Body.String())
	}
}
