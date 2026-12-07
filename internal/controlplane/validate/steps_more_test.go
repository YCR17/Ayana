package validate

import (
	"testing"

	"ayana/pkg/config"
)

// A ban between the router and the split: router → ban → split, with a caught cable to a fixed response.
func withBan(extra ...config.Node) config.Domain {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "ban", Kind: config.NodeBan}, config.Node{ID: "trap", Kind: config.NodeMock, MockStatus: 418})
	d.Routes.Nodes = append(d.Routes.Nodes, extra...)
	d.Routes.Edges[0] = config.Edge{ID: "e1", From: "router", To: "ban"}
	d.Routes.Edges = append(d.Routes.Edges,
		config.Edge{ID: "e4", From: "ban", To: "split"},
		config.Edge{ID: "e5", From: "ban", To: "trap", Branch: config.BranchCaught})
	return d
}

func TestBanHasAPlainCableAndACaughtOne(t *testing.T) {
	if ps := Domain(withBan(), services); len(ps) != 0 {
		t.Fatalf("a ban with both cables is fine, got %v", ps)
	}
	d := withBan()
	d.Routes.Edges = d.Routes.Edges[:len(d.Routes.Edges)-1]
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("the caught cable is optional, got %v", ps)
	}
	d = withBan(config.Node{ID: "trap2", Kind: config.NodeMock, MockStatus: 200})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "e6", From: "ban", To: "trap2", Branch: config.BranchCaught})
	if ps := Domain(d, services); !has(ps, "one caught cable at most") {
		t.Fatalf("two caught cables, got %v", ps)
	}
}

func TestCaughtCableBelongsToBans(t *testing.T) {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "m", Kind: config.NodeMock, MockStatus: 200})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "split", To: "m", Branch: config.BranchCaught, Weight: nil})
	if ps := Domain(d, services); !has(ps, "caught cable") {
		t.Fatalf("a split has no caught cable, got %v", ps)
	}
}

func TestBanCannotStandInFrontOfTheRouter(t *testing.T) {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "ban", Kind: config.NodeBan})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "ban", To: "router"})
	if ps := Domain(d, services); !has(ps, "one-way step") {
		t.Fatalf("a ban has two ways out, got %v", ps)
	}
}

func TestBanSettings(t *testing.T) {
	d := withBan()
	d.Routes.Nodes[len(d.Routes.Nodes)-2].BanPaths = []string{"env"}
	d.Routes.Nodes[len(d.Routes.Nodes)-2].BanMinutes = config.BanMaxMinutes + 1
	d.Routes.Nodes[len(d.Routes.Nodes)-2].BanTarpitSec = config.BanMaxTarpitSec + 1
	d.Routes.Nodes[len(d.Routes.Nodes)-2].BanStrikes = -1
	ps := Domain(d, services)
	for _, part := range []string{"ban_paths", "ban_minutes", "ban_tarpit_sec", "ban_strikes"} {
		if !has(ps, part) {
			t.Fatalf("want a problem with %s, got %v", part, ps)
		}
	}
}

func TestCORSSettings(t *testing.T) {
	add := func(n config.Node) config.Domain {
		d := base()
		n.ID = "cors"
		d.Routes.Nodes = append(d.Routes.Nodes, n)
		d.Routes.Edges[0] = config.Edge{ID: "e1", From: "router", To: "cors"}
		d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "e4", From: "cors", To: "split"})
		return d
	}
	if ps := Domain(add(config.Node{Kind: config.NodeCORS, CORSOrigins: []string{"https://app.example.com", "https://*.example.com", "http://localhost:3000"}, CORSCredentials: true}), services); len(ps) != 0 {
		t.Fatalf("named origins with cookies are fine, got %v", ps)
	}
	cases := map[string]config.Node{
		"cors_origins":     {Kind: config.NodeCORS},
		"cors_credentials": {Kind: config.NodeCORS, CORSOrigins: []string{"*"}, CORSCredentials: true},
	}
	for part, n := range cases {
		if ps := Domain(add(n), services); !has(ps, part) {
			t.Fatalf("%s: got %v", part, ps)
		}
	}
	for _, bad := range []string{"app.example.com", "https://app.example.com/path", "ftp://x.com", "https://user@x.com", "https://x.com?a=1"} {
		if ps := Domain(add(config.Node{Kind: config.NodeCORS, CORSOrigins: []string{bad}}), services); !has(ps, "cors_origins") {
			t.Fatalf("%q must not pass, got %v", bad, ps)
		}
	}
	if ps := Domain(add(config.Node{Kind: config.NodeCORS, CORSOrigins: []string{"*"}}), services); len(ps) != 0 {
		t.Fatalf("* without cookies is fine, got %v", ps)
	}
}

func TestMatchOriginSettings(t *testing.T) {
	add := func(n config.Node) config.Domain {
		d := base()
		n.ID, n.Kind, n.MatchOn = "m", config.NodeMatch, config.MatchOrigin
		d.Routes.Nodes = append(d.Routes.Nodes, n)
		d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "router", To: "m"}, config.Edge{ID: "y", From: "m", To: "a"})
		return d
	}
	for _, ok := range []config.Node{
		{Value: "tunnel"}, {Value: "tunnel, lan, local, internet"}, {Value: "TUNNEL"},
		{Value: "address", ConnFrom: []string{"10.0.1.0/24", "172.18.0.5"}},
		{Value: "lan, address", ConnFrom: []string{"10.0.1.0/24"}},
	} {
		if ps := Domain(add(ok), services); len(ps) != 0 {
			t.Fatalf("%+v should be fine, got %v", ok, ps)
		}
	}
	if ps := Domain(add(config.Node{}), services); !has(ps, "pick where it comes from") {
		t.Fatalf("nothing to compare: %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "cloudflare"}), services); !has(ps, "use tunnel, lan, local, internet or address") {
		t.Fatalf("an unknown kind: %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "address", ConnFrom: []string{"10.0.1.0/99"}}), services); !has(ps, "conn_from") {
		t.Fatalf("a bad range: %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "address"}), services); !has(ps, "write the addresses") {
		t.Fatalf("the address kind with no addresses: %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "lan", ConnFrom: []string{"10.0.1.0/24"}}), services); !has(ps, "go with") {
		t.Fatalf("addresses without the address kind: %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "tunnel, lan", TunnelFrom: []string{"10.0.1.0/24", "172.18.0.5"}}), services); len(ps) != 0 {
		t.Fatalf("the tunnel's own addresses are fine, got %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "tunnel", TunnelFrom: []string{"10.0.1.0/99"}}), services); !has(ps, "tunnel_from") {
		t.Fatalf("a bad tunnel range: %v", ps)
	}
	if ps := Domain(add(config.Node{Value: "lan", TunnelFrom: []string{"10.0.1.0/24"}}), services); !has(ps, "go with") {
		t.Fatalf("tunnel addresses without the tunnel kind: %v", ps)
	}
}

func TestBodyLimitAndSticky(t *testing.T) {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "lim", Kind: config.NodeBodyLimit}, config.Node{ID: "z", Kind: config.NodeCompress})
	d.Routes.Edges[0] = config.Edge{ID: "e1", From: "router", To: "lim"}
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "e4", From: "lim", To: "z"}, config.Edge{ID: "e5", From: "z", To: "split"})
	if ps := Domain(d, services); !has(ps, "max_body_kb") {
		t.Fatalf("a limit needs a size, got %v", ps)
	}
	d.Routes.Nodes[len(d.Routes.Nodes)-2].MaxBodyKB = 512
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("both are one-way steps and may be in front of the router, got %v", ps)
	}

	d = base()
	d.Routes.Nodes[1].StickyBy = "cookie"
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("a sticky split is fine, got %v", ps)
	}
	d.Routes.Nodes[1].StickyBy = "header"
	if ps := Domain(d, services); !has(ps, "sticky_by") {
		t.Fatalf("only ip or cookie, got %v", ps)
	}
}
