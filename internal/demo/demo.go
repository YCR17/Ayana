// Package demo starts two small backends, seeds an empty database with services and
// domains that use them, and sends steady traffic, so the dashboard has live data.
package demo

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/http"
	"time"

	"ayana/internal/store"
	"ayana/pkg/config"
)

// Backends listens on two local ports: abc-1 (older, a few errors) and abc-2.
func Backends(ctx context.Context, log *slog.Logger) (abc1, abc2 string, err error) {
	start := func(name string, port int, errPct int, slowMs int) (string, error) {
		// A fixed port keeps service URLs the same across restarts, so older snapshots on the
		// timeline still point at live backends. Any free port if that one is taken.
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			ln, err = net.Listen("tcp", "127.0.0.1:0")
		}
		if err != nil {
			return "", err
		}
		mux := http.NewServeMux()
		mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) })
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(time.Duration(5+rand.IntN(slowMs)) * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			if rand.IntN(100) < errPct {
				w.WriteHeader(500)
				_ = json.NewEncoder(w).Encode(map[string]any{"message": "pq: duplicate key value violates unique constraint", "stack_trace": "at OrderRepo.insert (/srv/app/repo/order.ts:88)", "status": 500})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"from": name, "path": r.URL.Path, "ray": r.Header.Get("Ayana-Ray")})
		})
		srv := &http.Server{Handler: mux}
		go func() { _ = srv.Serve(ln) }()
		go func() { <-ctx.Done(); _ = srv.Close() }()
		url := "http://" + ln.Addr().String()
		log.Info("demo backend", "name", name, "url", url)
		return url, nil
	}
	if abc1, err = start("abc-1", 18081, 6, 160); err != nil {
		return
	}
	abc2, err = start("abc-2", 18082, 0, 90)
	return
}

func w(n int) *int { return &n }

// Seed points the demo services at this run's backends (fixed ports unless taken) and, on
// an empty store, adds the demo domains.
func Seed(ctx context.Context, st *store.Store, abc1, abc2 string) error {
	svcs := []config.Service{
		{ID: "svc_abc1", Name: "abc-1", URL: abc1, Tags: []string{"app", "v1.8"}, Notes: "Demo backend, older version with a few errors."},
		{ID: "svc_abc2", Name: "abc-2", URL: abc2, Tags: []string{"app", "v1.9"}, Notes: "Demo backend."},
	}
	moved := false
	for _, s := range svcs {
		if cur, err := st.GetService(ctx, s.ID); err == nil {
			moved = moved || cur.URL != s.URL
			cur.URL = s.URL // keep the operator's edits, follow the new port
			s = cur
		}
		s.Defaults()
		if _, err := st.PutService(ctx, s); err != nil {
			return err
		}
	}
	// A port change is a change to the edge: put it on the timeline like any other.
	if snaps, err := st.ListEdgeSnapshots(ctx, 1); moved && err == nil && len(snaps) > 0 {
		if _, err := st.SnapshotEdge(ctx, "ayana", "Demo backends moved to "+abc1+" and "+abc2); err != nil {
			return err
		}
	}
	if ds, err := st.ListDomains(ctx); err != nil || len(ds) > 0 {
		return err
	}

	app := config.Domain{ID: "app-localhost", Host: "app.localhost", Routes: config.RouteGraph{
		Nodes: []config.Node{
			{ID: "router", Kind: config.NodeRouter},
			{ID: "match", Kind: config.NodeMatch, Header: "X-Dev-Route", Value: "budi", X: 250, Y: 0},
			{ID: "mock", Kind: config.NodeMock, MockStatus: 200, MockBody: `{"from":"budi's mock"}`, X: 490, Y: 0},
			{ID: "split", Kind: config.NodeSplitter, X: 250, Y: 120},
			{ID: "abc1", Kind: config.NodeUpstream, ServiceID: "svc_abc1", Drain: 30, X: 490, Y: 80},
			{ID: "abc2", Kind: config.NodeUpstream, ServiceID: "svc_abc2", Breaker: &config.Breaker{ErrorThresholdPct: 50, CooldownSec: 15}, X: 490, Y: 180},
		},
		Edges: []config.Edge{
			{ID: "e-match", From: "router", To: "match"},
			{ID: "e-mock", From: "match", To: "mock"},
			{ID: "e-split", From: "router", To: "split"},
			{ID: "e-abc1", From: "split", To: "abc1", Weight: w(20)},
			{ID: "e-abc2", From: "split", To: "abc2", Weight: w(80)},
		},
	}}
	app.Pipeline.RateLimit = config.RateLimit{Enabled: true, RPS: 200, Burst: 400, Key: "ip", Status: 429}
	app.Pipeline.Sanitizer = config.Masking{Enabled: true, MaskCards: true, MaskTokens: true, MaskPII: true}
	app.Pipeline.WAF = config.WAF{Enabled: true, Mode: "detection", Ruleset: "owasp-crs-v4", Paranoia: 1, AnomalyThreshold: 5, Exclusions: []config.WAFExclusion{}}
	app.Sanitizer = []config.SanitizerRule{{
		ID: "san_1", MatchStatus: []int{500, 502, 503}, MatchContentType: "application/json", Action: "mutate_json",
		Operations: []config.Operation{
			{Op: "replace", Path: "message", Value: "Layanan sedang dalam pemeliharaan."},
			{Op: "delete", Path: "stack_trace"},
			{Op: "inject", Path: "ray_id", Value: "{{request.ray_id}}"},
		},
	}}

	shop := config.Domain{ID: "shop-localhost", Host: "shop.localhost"}

	for _, d := range []config.Domain{app, shop} {
		d.Defaults()
		if _, err := st.ApplyDomain(ctx, d, "demo", "Created by the demo"); err != nil {
			return fmt.Errorf("seed %s: %w", d.Host, err)
		}
	}
	return nil
}

// Traffic sends a steady stream of requests to the proxy until ctx ends.
func Traffic(ctx context.Context, proxyAddr, httpsAddr string, perSecond int) {
	client := &http.Client{Timeout: 5 * time.Second}
	scheme, addr := "http://", proxyAddr
	if httpsAddr != "" {
		// Visitors use HTTPS when Ayana serves it; the demo trusts whatever certificate it gets.
		scheme, addr = "https://", httpsAddr
		client.Transport = &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // demo traffic only
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, httpsAddr)
			},
			ForceAttemptHTTP2: true,
		}
	}
	paths := []string{"/api/products", "/api/cart", "/api/checkout", "/", "/assets/app.js"}
	// Now and then something a firewall should notice.
	attacks := []string{
		"/api/products?id=1%27%20OR%20%271%27%3D%271",
		"/search?q=%3Cscript%3Ealert(document.cookie)%3C%2Fscript%3E",
		"/download?file=..%2F..%2F..%2Fetc%2Fpasswd",
		"/api/cart?cmd=%3Bcat%20%2Fetc%2Fshadow",
	}
	tick := time.NewTicker(time.Second / time.Duration(perSecond))
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			go func() {
				host := "app.localhost"
				if rand.IntN(20) == 0 {
					host = "shop.localhost"
				}
				path := paths[rand.IntN(len(paths))]
				if rand.IntN(50) == 0 {
					path = attacks[rand.IntN(len(attacks))]
				}
				target := scheme + addr + path
				if httpsAddr != "" {
					target = scheme + host + path // the name goes into SNI; the dialer goes to Ayana
				}
				req, _ := http.NewRequestWithContext(ctx, "GET", target, nil)
				req.Host = host
				req.Header.Set("User-Agent", "Mozilla/5.0 (demo)")
				req.Header.Set("Accept", "application/json, text/html")
				if rand.IntN(40) == 0 {
					req.Header.Set("X-Dev-Route", "budi")
				}
				if resp, err := client.Do(req); err == nil {
					resp.Body.Close()
				}
			}()
		}
	}
}
