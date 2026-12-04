package router

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ayana/internal/dataplane/geoip"
	"ayana/internal/tunnel"
	"ayana/pkg/config"
)

func TestCountryAndNetworkFilter(t *testing.T) {
	a := backend(t, "abc", 200, nil)
	d := config.Domain{
		ID: "shop", Host: "shop.example.com",
		Routes: config.RouteGraph{
			Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: a.URL}},
			Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
		},
	}
	d.Defaults()
	d.Pipeline.GeoIP = config.GeoIP{Enabled: true, Mode: "block", Country: []string{"KP"}, ASN: []string{"AS14061"}, AllowIP: []string{"45.148.10.7"}}
	rt, hub := setup(t, d)

	csv := filepath.Join(t.TempDir(), "asn.csv")
	_ = os.WriteFile(csv, []byte("45.148.10.0,45.148.11.255,14061,DigitalOcean\n"), 0o600)
	db, err := geoip.Load("", csv)
	if err != nil {
		t.Fatal(err)
	}
	rt.SetGeo(db)

	// Behind Cloudflare: the country comes from CF-IPCountry.
	visit := func(ip, country string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "http://shop.example.com/", nil)
		r.RemoteAddr = "127.0.0.1:50000"
		r.Header.Set("CF-Connecting-IP", ip)
		if country != "" {
			r.Header.Set("CF-IPCountry", country)
		}
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, r)
		return rec
	}
	if rec := visit("175.45.176.1", "KP"); rec.Code != 403 || !strings.Contains(rec.Body.String(), "blocked_region") {
		t.Fatalf("blocked country: %d %s", rec.Code, rec.Body.String())
	}
	if hub.Recent("shop", 1)[0].Blocked != "geo_ip" {
		t.Fatalf("recorded as: %+v", hub.Recent("shop", 1)[0])
	}
	if rec := visit("36.68.201.4", "ID"); rec.Code != 200 {
		t.Fatalf("allowed country: %d", rec.Code)
	}
	if rec := visit("45.148.10.240", "NL"); rec.Code != 403 {
		t.Fatalf("data-centre network must be blocked: %d", rec.Code)
	}
	if rec := visit("45.148.10.7", "NL"); rec.Code != 200 {
		t.Fatalf("the always-allow list passes the filter: %d", rec.Code)
	}
	if rec := visit("8.8.8.8", ""); rec.Code != 200 {
		t.Fatalf("an unknown country is never locked out: %d", rec.Code)
	}
}

func TestLocalTunnelStep(t *testing.T) {
	everyday := backend(t, "everyday", 200, nil)
	copies := make(chan string, 4)
	laptop := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Ayana-Mirror") == "1" {
			copies <- r.URL.Path
		}
		_, _ = io.WriteString(w, "from budi's laptop "+r.URL.Path)
	}))
	defer laptop.Close()

	// Requests with X-Dev-Route: budi go to the tunnel; the rest to the everyday service.
	d := config.Domain{
		ID: "shop", Host: "shop.example.com",
		Routes: config.RouteGraph{
			Nodes: []config.Node{
				{ID: "router", Kind: config.NodeRouter},
				{ID: "m", Kind: config.NodeMatch, Header: "X-Dev-Route", Value: "budi"},
				{ID: "t", Kind: config.NodeTunnel, TunnelID: "tun_budi"},
				{ID: "u", Kind: config.NodeUpstream, Address: everyday.URL},
			},
			Edges: []config.Edge{{ID: "e1", From: "router", To: "m"}, {ID: "e2", From: "m", To: "t"}, {ID: "e3", From: "router", To: "u"}},
		},
	}
	rt, _ := setup(t, d)
	hub := tunnel.NewHub(func(_ *http.Request, tok string) (string, bool) { return "budi", tok == "ayt_ok" }, nil)
	rt.SetTunnels(hub)
	edge := httptest.NewServer(rt)
	defer edge.Close()

	call := func(dev string) (int, string) {
		req, _ := http.NewRequest("GET", edge.URL+"/cart", nil)
		req.Host = "shop.example.com"
		if dev != "" {
			req.Header.Set("X-Dev-Route", dev)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(b)
	}

	if code, body := call("budi"); code != 502 || !strings.Contains(body, "tunnel_not_connected") {
		t.Fatalf("before link: %d %s", code, body)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = tunnel.Link(ctx, tunnel.LinkOptions{Edge: edge.URL, Token: "ayt_ok", Tunnel: "tun_budi", Target: laptop.URL})
	}()
	deadline := time.Now().Add(3 * time.Second)
	for !hub.Connected("tun_budi") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}

	if code, body := call("budi"); code != 200 || body != "from budi's laptop /cart" {
		t.Fatalf("through the tunnel: %d %s", code, body)
	}
	if code, body := call(""); code != 200 || !strings.Contains(body, "everyday") {
		t.Fatalf("everyone else: %d %s", code, body)
	}

	// A shadow copy to the laptop: the visitor gets the everyday answer, the laptop a copy.
	d.Routes = config.RouteGraph{
		Nodes: []config.Node{
			{ID: "router", Kind: config.NodeRouter},
			{ID: "c", Kind: config.NodeMirror, SampleRatePct: 100},
			{ID: "t", Kind: config.NodeTunnel, TunnelID: "tun_budi"},
			{ID: "u", Kind: config.NodeUpstream, Address: everyday.URL},
		},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "c"}, {ID: "e2", From: "c", To: "t"}, {ID: "e3", From: "router", To: "u"}},
	}
	d.Defaults()
	rt.Swap([]config.Domain{d}, nil)
	if code, body := call(""); code != 200 || !strings.Contains(body, "everyday") {
		t.Fatalf("visitor with a copy running: %d %s", code, body)
	}
	select {
	case p := <-copies:
		if p != "/cart" {
			t.Fatalf("copy went to %s", p)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the laptop never got the shadow copy")
	}

	// A site sent straight to the tunnel, no header: every request reaches the laptop.
	d.Routes = config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "t", Kind: config.NodeTunnel, TunnelID: "tun_budi"}},
		Edges: []config.Edge{{ID: "e1", From: "router", To: "t"}},
	}
	d.Defaults()
	rt.Swap([]config.Domain{d}, nil)
	if code, body := call(""); code != 200 || body != "from budi's laptop /cart" {
		t.Fatalf("whole site through the tunnel: %d %s", code, body)
	}
}
