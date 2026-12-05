package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ayana/internal/dataplane/router"
	"ayana/internal/dataplane/upstream"
	"ayana/internal/store"
	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

type env struct {
	api    http.Handler
	router *router.Router
	store  *store.Store
	t      *testing.T
}

func newEnv(t *testing.T, token string) *env {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	pool := upstream.NewPool()
	t.Cleanup(pool.Close)
	hub := telemetry.New(100)
	rt := router.New(pool, hub)
	s := &Server{Store: st, Router: rt, Pool: pool, Hub: hub, Token: token, Origins: []string{"http://localhost:3000"}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := s.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.StartTimeline(context.Background()); err != nil {
		t.Fatal(err)
	}
	return &env{api: s.Handler(), router: rt, store: st, t: t}
}

func (e *env) do(method, path string, body any, token ...string) (*httptest.ResponseRecorder, map[string]any) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	r := httptest.NewRequest(method, path, rd)
	if len(token) > 0 {
		r.Header.Set("Authorization", "Bearer "+token[0])
	}
	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, r)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func TestEndToEnd(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "hello from backend-abc")
	}))
	defer backend.Close()
	e := newEnv(t, "")

	// 1. register a service by hand
	rec, svc := e.do("POST", "/v1/services", config.Service{Name: "backend-abc", URL: backend.URL})
	if rec.Code != 201 {
		t.Fatalf("create service: %d %s", rec.Code, rec.Body.String())
	}
	svcID := svc["id"].(string)

	// 2. add a domain with only its host: visitors get the placeholder
	rec, _ = e.do("POST", "/v1/domains", map[string]any{"host": "shop.example.com"})
	if rec.Code != 201 {
		t.Fatalf("create domain: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "shop.example.com"); !strings.Contains(got, "Coming soon") {
		t.Fatalf("placeholder: %q", got)
	}

	// 3. route it to the service: the change is live without a restart
	routes := config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, ServiceID: svcID}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
	}
	rec, d := e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": config.Domain{Host: "shop.example.com", Routes: routes}, "summary": "Route to backend-abc"})
	if rec.Code != 200 || d["version"].(float64) != 2 {
		t.Fatalf("apply: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "shop.example.com"); got != "hello from backend-abc" {
		t.Fatalf("routed: %q", got)
	}

	// 4. a broken config is refused with field-level problems
	bad := routes
	bad.Nodes = append([]config.Node{}, routes.Nodes...)
	bad.Nodes[1].ServiceID = "svc_missing"
	rec, body := e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": config.Domain{Host: "shop.example.com", Routes: bad}})
	if rec.Code != 422 || body["problems"] == nil {
		t.Fatalf("validation: %d %s", rec.Code, rec.Body.String())
	}

	// 5. a used service can't be deleted
	if rec, _ := e.do("DELETE", "/v1/services/"+svcID, nil); rec.Code != 409 {
		t.Fatalf("delete used service: %d", rec.Code)
	}

	// 6. roll back to v1: placeholder again, as v3
	rec, d = e.do("POST", "/v1/domains/shop-example-com/snapshots/1/rollback", nil)
	if rec.Code != 200 || d["version"].(float64) != 3 {
		t.Fatalf("rollback: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "shop.example.com"); !strings.Contains(got, "Coming soon") {
		t.Fatalf("after rollback: %q", got)
	}

	// 7. requests are recorded per domain
	rec, _ = e.do("GET", "/v1/domains/shop-example-com/requests", nil)
	var recs []telemetry.Record
	_ = json.Unmarshal(rec.Body.Bytes(), &recs)
	if len(recs) != 3 {
		t.Fatalf("want 3 recorded requests, got %d", len(recs))
	}
}

func TestSecretsNeverLeave(t *testing.T) {
	e := newEnv(t, "")
	e.do("POST", "/v1/domains", map[string]any{"host": "api.example.com"})
	// Login steps: one for API keys (its first key made on the map, sent once), one for people.
	const first = "ayk_made_on_the_map_0123456789"
	cfg := config.Domain{Host: "api.example.com", Routes: config.RouteGraph{Nodes: []config.Node{
		{ID: "router", Kind: config.NodeRouter},
		{ID: "keys", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "api_key", APIHeader: "X-API-Key", APIKeys: []config.APIKey{{ID: "k1", Label: "first", Key: first}}}},
		{ID: "people", Kind: config.NodeLogin, Auth: &config.Auth{Kind: "basic", Realm: "Staff", Users: []config.BasicUser{{Name: "ops", Password: "open sesame 42"}}}},
	}}}
	if rec, _ := e.do("PUT", "/v1/domains/api-example-com", map[string]any{"config": cfg}); rec.Code != 200 {
		t.Fatalf("login steps: %d %s", rec.Code, rec.Body.String())
	}
	rec, body := e.do("POST", "/v1/domains/api-example-com/api-keys", map[string]string{"label": "Mobile app"})
	if rec.Code != 201 || !strings.HasPrefix(body["key"].(string), "ayk_") {
		t.Fatalf("create key: %d %s", rec.Code, rec.Body.String())
	}
	if rec, _ := e.do("POST", "/v1/domains/api-example-com/users", map[string]string{"name": "qa", "password": "correct horse battery"}); rec.Code != 201 {
		t.Fatalf("add person: %d %s", rec.Code, rec.Body.String())
	}
	stored, _ := e.store.GetDomain(context.Background(), "api-example-com")
	for _, n := range stored.Routes.Nodes {
		if n.Auth == nil {
			continue
		}
		for _, k := range n.Auth.APIKeys {
			if k.Key != "" || len(k.Hash) != 64 {
				t.Fatalf("a key is kept as its hash only: %+v", k)
			}
		}
		for _, u := range n.Auth.Users {
			if u.Password != "" || !strings.HasPrefix(u.Hash, "$2a$") {
				t.Fatalf("a password is kept as its hash only: %+v", u)
			}
		}
	}

	for _, path := range []string{"/v1/domains", "/v1/domains/api-example-com", "/v1/domains/api-example-com/snapshots"} {
		rec, _ := e.do("GET", path, nil)
		if strings.Contains(rec.Body.String(), `"hash"`) || strings.Contains(rec.Body.String(), "$2a$") || strings.Contains(rec.Body.String(), first) {
			t.Fatalf("%s leaked a secret: %s", path, rec.Body.String())
		}
	}
}

func TestToken(t *testing.T) {
	e := newEnv(t, "s3cret")
	if rec, _ := e.do("GET", "/v1/domains", nil); rec.Code != 401 {
		t.Fatalf("no token: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/domains", nil, "s3cret"); rec.Code != 200 {
		t.Fatalf("with token: %d", rec.Code)
	}
	if rec, _ := e.do("GET", "/v1/health", nil); rec.Code != 200 {
		t.Fatalf("health is open: %d", rec.Code)
	}
}

// The dashboard sends Ayana-Author so history shows who changed what.
func TestCORSPreflight(t *testing.T) {
	e := newEnv(t, "")
	r := httptest.NewRequest("OPTIONS", "/v1/domains", nil)
	r.Header.Set("Origin", "http://localhost:3000")
	r.Header.Set("Access-Control-Request-Headers", "ayana-author,content-type")
	rec := httptest.NewRecorder()
	e.api.ServeHTTP(rec, r)
	allowed := strings.ToLower(rec.Header().Get("Access-Control-Allow-Headers"))
	if rec.Code != 204 || !strings.Contains(allowed, "ayana-author") || rec.Header().Get("Access-Control-Allow-Origin") != "http://localhost:3000" {
		t.Fatalf("preflight: %d %v", rec.Code, rec.Header())
	}
}

func hit(h http.Handler, host string) string {
	r := httptest.NewRequest("GET", "http://"+host+"/", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec.Body.String()
}
