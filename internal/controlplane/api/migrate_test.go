package api

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"ayana/internal/dataplane/router"
	"ayana/internal/dataplane/upstream"
	"ayana/internal/store"
	"ayana/internal/telemetry"
	"ayana/pkg/config"
)

// A site stored while its firewall and rate limit still ran in front of every route gets them
// as steps on disk, once, at start-up.
func TestMoveChecksIntoSteps(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	old := config.Domain{ID: "shop", Host: "shop.example.com", Access: "direct", Cert: config.Cert{Mode: "none"}, Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: "http://127.0.0.1:9"}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
	}}
	old.Pipeline.WAF = config.WAF{Enabled: true, Mode: "prevention", Ruleset: "owasp-crs-v4", Paranoia: 1, AnomalyThreshold: 5}
	old.Pipeline.RateLimit = config.RateLimit{Enabled: true, RPS: 10, Burst: 20, Key: "ip", Status: 429}
	if _, err := st.ApplyDomain(ctx, old, "test", "stored the old way"); err != nil {
		t.Fatal(err)
	}
	pool := upstream.NewPool()
	defer pool.Close()
	s := &Server{Store: st, Router: router.New(pool, telemetry.New(10)), Pool: pool, Hub: telemetry.New(10), Log: slog.New(slog.NewTextHandler(io.Discard, nil))}

	for range 2 { // the second time there is nothing left to move
		if err := s.MoveChecksIntoSteps(ctx); err != nil {
			t.Fatal(err)
		}
	}
	d, err := st.GetDomain(ctx, "shop")
	if err != nil {
		t.Fatal(err)
	}
	if d.Pipeline.WAF.Enabled || d.Pipeline.RateLimit.Enabled {
		t.Fatal("the old switches go off")
	}
	front := d.Routes.Front()
	kinds := []config.NodeKind{}
	for _, id := range front {
		for _, n := range d.Routes.Nodes {
			if n.ID == id {
				kinds = append(kinds, n.Kind)
			}
		}
	}
	if len(kinds) != 2 || kinds[0] != config.NodeLimit || kinds[1] != config.NodeFirewall {
		t.Fatalf("in front of the router, in order: %v", kinds)
	}
	if snaps, _ := st.ListSnapshots(ctx, "shop", 10); len(snaps) != 2 {
		t.Fatalf("one new version, not one per start: %d versions", len(snaps))
	}
}
