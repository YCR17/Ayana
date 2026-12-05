package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ayana/pkg/config"
)

func routeTo(svcID string) config.RouteGraph {
	return config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, ServiceID: svcID}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
	}
}

func timeline(e *env) []config.EdgeSnapshot {
	e.t.Helper()
	rec, _ := e.do("GET", "/v1/edge/snapshots", nil)
	var snaps []config.EdgeSnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snaps); err != nil {
		e.t.Fatalf("timeline: %s", rec.Body.String())
	}
	return snaps
}

func TestEdgeTimelineChangesetBackupRestore(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "hello from backend-abc")
	}))
	defer backend.Close()
	e := newEnv(t, "")

	first := timeline(e)
	if len(first) != 1 {
		t.Fatalf("start-up should leave one point on the timeline, got %d", len(first))
	}
	startID := first[0].ID

	// Every change adds a point.
	_, svc := e.do("POST", "/v1/services", config.Service{Name: "backend-abc", URL: backend.URL})
	svcID := svc["id"].(string)
	e.do("POST", "/v1/domains", map[string]any{"host": "shop.example.com"})
	e.do("POST", "/v1/domains", map[string]any{"host": "blog.example.com", "access": "tunnel"})
	if n := len(timeline(e)); n != 4 {
		t.Fatalf("want 4 points after 3 changes, got %d", n)
	}

	// One changeset points both sites at the shared service; all or nothing.
	rec, _ := e.do("POST", "/v1/changeset", map[string]any{
		"summary": "Share backend-abc",
		"sites": []config.Domain{
			{ID: "shop-example-com", Host: "shop.example.com", Routes: routeTo(svcID)},
			{ID: "blog-example-com", Host: "blog.example.com", Access: "tunnel", Routes: routeTo(svcID)},
		},
	})
	if rec.Code != 200 {
		t.Fatalf("changeset: %d %s", rec.Code, rec.Body.String())
	}
	for _, h := range []string{"shop.example.com", "blog.example.com"} {
		if got := hit(e.router, h); got != "hello from backend-abc" {
			t.Fatalf("%s after changeset: %q", h, got)
		}
	}
	if tl := timeline(e); tl[0].Summary != "Share backend-abc" || tl[0].Sites != 2 || tl[0].Services != 1 {
		t.Fatalf("changeset point: %+v", tl[0])
	}

	// A changeset with one bad site changes nothing.
	rec, body := e.do("POST", "/v1/changeset", map[string]any{
		"sites": []config.Domain{
			{ID: "shop-example-com", Host: "shop.example.com"},
			{ID: "blog-example-com", Host: "blog.example.com", Routes: routeTo("svc_missing")},
		},
	})
	if rec.Code != 422 || body["problems"] == nil {
		t.Fatalf("bad changeset: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "shop.example.com"); got != "hello from backend-abc" {
		t.Fatalf("a refused changeset must not touch shop: %q", got)
	}

	// A login step (not on a route yet), so we can check that backups never carry its hash but
	// restore keeps it.
	withLogin := config.Domain{Host: "shop.example.com", Routes: routeTo(svcID)}
	withLogin.Routes.Nodes = append(withLogin.Routes.Nodes, config.Node{ID: "staff", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "basic", Users: []config.BasicUser{{Name: "qa", Password: "correct horse battery"}}}})
	if rec, _ := e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": withLogin}); rec.Code != 200 {
		t.Fatalf("login step: %d %s", rec.Code, rec.Body.String())
	}

	rec, _ = e.do("GET", "/v1/backup", nil)
	if rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("backup: %d %v", rec.Code, rec.Header())
	}
	if strings.Contains(rec.Body.String(), "$2a$") || strings.Contains(rec.Body.String(), `"hash"`) {
		t.Fatalf("backup leaked a hash")
	}
	var bk config.Backup
	if err := json.Unmarshal(rec.Body.Bytes(), &bk); err != nil || bk.Format != config.BackupFormat || len(bk.State.Sites) != 2 {
		t.Fatalf("backup body: %v %+v", err, bk)
	}

	// Break shop, then restore: shop routes again, blog keeps its version, qa keeps the hash.
	broken, _ := e.store.GetDomain(context.Background(), "shop-example-com")
	broken.Routes.Edges = nil // every step stays, nothing is connected
	e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": public(broken)})
	blogBefore, _ := e.store.GetDomain(context.Background(), "blog-example-com")

	rec, body = e.do("POST", "/v1/restore?dry_run=1", bk)
	if rec.Code != 200 {
		t.Fatalf("dry run: %d %s", rec.Code, rec.Body.String())
	}
	changes := body["changes"].([]any)
	if len(changes) != 1 || changes[0].(map[string]any)["name"] != "shop.example.com" {
		t.Fatalf("dry run should list only shop: %v", changes)
	}
	if !strings.Contains(hit(e.router, "shop.example.com"), "Coming soon") {
		t.Fatal("a dry run must not change the edge")
	}

	rec, _ = e.do("POST", "/v1/restore", bk)
	if rec.Code != 200 {
		t.Fatalf("restore: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "shop.example.com"); got != "hello from backend-abc" {
		t.Fatalf("after restore: %q", got)
	}
	blogAfter, _ := e.store.GetDomain(context.Background(), "blog-example-com")
	if blogAfter.Version != blogBefore.Version {
		t.Fatalf("an unchanged site keeps its version: %d -> %d", blogBefore.Version, blogAfter.Version)
	}
	shop, _ := e.store.GetDomain(context.Background(), "shop-example-com")
	var people []config.BasicUser
	for _, n := range shop.Routes.Nodes {
		if n.ID == "staff" && n.Auth != nil {
			people = n.Auth.Users
		}
	}
	if len(people) != 1 || !strings.HasPrefix(people[0].Hash, "$2a$") {
		t.Fatalf("restore must keep the stored password hash: %+v", people)
	}

	// Preview, then roll the whole edge back to start-up: no sites, no services.
	rec, body = e.do("GET", "/v1/edge/snapshots/"+itoa(startID), nil)
	if rec.Code != 200 || len(body["changes"].([]any)) != 3 {
		t.Fatalf("preview: %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "$2a$") {
		t.Fatal("snapshot preview leaked a hash")
	}
	rec, _ = e.do("POST", "/v1/edge/snapshots/"+itoa(startID)+"/rollback", nil)
	if rec.Code != 200 {
		t.Fatalf("rollback: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "shop.example.com"); got == "hello from backend-abc" {
		t.Fatal("shop should be gone after rolling back to start-up")
	}
	st, _ := e.store.State(context.Background())
	if len(st.Sites) != 0 || len(st.Services) != 0 {
		t.Fatalf("rollback left %d sites and %d services", len(st.Sites), len(st.Services))
	}

	// And the rollback itself can be undone.
	tl := timeline(e)
	if !strings.HasPrefix(tl[0].Summary, "Rolled back to #") {
		t.Fatalf("rollback point: %+v", tl[0])
	}
	rec, _ = e.do("POST", "/v1/edge/snapshots/"+itoa(tl[1].ID)+"/rollback", nil)
	if rec.Code != 200 || hit(e.router, "blog.example.com") != "hello from backend-abc" {
		t.Fatalf("undo rollback: %d %s", rec.Code, rec.Body.String())
	}
}

func TestRestoreRefusesBadFiles(t *testing.T) {
	e := newEnv(t, "")
	if rec, _ := e.do("POST", "/v1/restore", map[string]any{"format": "something-else"}); rec.Code != 422 {
		t.Fatalf("wrong format: %d", rec.Code)
	}
	bk := config.Backup{Format: config.BackupFormat, State: config.EdgeState{Sites: []config.Domain{
		{Host: "a.example.com"}, {Host: "a.example.com", ID: "other"},
	}}}
	if rec, body := e.do("POST", "/v1/restore", bk); rec.Code != 422 || body["problems"] == nil {
		t.Fatalf("duplicate hosts: %d %v", rec.Code, body)
	}
}

func TestDiagnostics(t *testing.T) {
	e := newEnv(t, "")
	rec, body := e.do("GET", "/v1/diagnostics", nil)
	if rec.Code != 200 || body["misrouted_hosts"] == nil || body["trusted_proxies"] == nil {
		t.Fatalf("diagnostics: %d %s", rec.Code, rec.Body.String())
	}
}

func itoa(n int64) string { b, _ := json.Marshal(n); return string(b) }
