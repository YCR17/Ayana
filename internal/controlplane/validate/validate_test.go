package validate

import (
	"strings"
	"testing"

	"ayana/pkg/config"
)

func w(n int) *int { return &n }

func base() config.Domain {
	d := config.Domain{ID: "app", Host: "app.example.com"}
	d.Defaults()
	d.Routes = config.RouteGraph{
		Nodes: []config.Node{
			{ID: "router", Kind: config.NodeRouter},
			{ID: "split", Kind: config.NodeSplitter},
			{ID: "a", Kind: config.NodeUpstream, ServiceID: "svc_a"},
			{ID: "b", Kind: config.NodeUpstream, Address: "http://10.0.0.5:8080"},
		},
		Edges: []config.Edge{
			{ID: "e1", From: "router", To: "split"},
			{ID: "e2", From: "split", To: "a", Weight: w(80)},
			{ID: "e3", From: "split", To: "b", Weight: w(20)},
		},
	}
	return d
}

var services = map[string]bool{"svc_a": true}

func has(ps []Problem, part string) bool {
	for _, p := range ps {
		if strings.Contains(p.Error(), part) {
			return true
		}
	}
	return false
}

func TestValidDomain(t *testing.T) {
	if ps := Domain(base(), services); len(ps) != 0 {
		t.Fatalf("want no problems, got %v", ps)
	}
}

func TestOnlyHostIsEnough(t *testing.T) {
	d := config.Domain{Host: "shop.example.com"}
	d.Defaults()
	if ps := Domain(d, nil); len(ps) != 0 {
		t.Fatalf("a domain with only a host should be valid, got %v", ps)
	}
}

func TestWeightsMustAddUp(t *testing.T) {
	d := base()
	d.Routes.Edges[1].Weight = w(70)
	if ps := Domain(d, services); !has(ps, "add up to 90%") {
		t.Fatalf("want weight problem, got %v", ps)
	}
}

func TestSwitchExits(t *testing.T) {
	d := base()
	d.Routes.Nodes[1] = config.Node{ID: "split", Kind: config.NodeSwitch, Active: "e3"}
	d.Routes.Edges[1] = config.Edge{ID: "e2", From: "split", To: "a", Name: "blue"}
	d.Routes.Edges[2] = config.Edge{ID: "e3", From: "split", To: "b"}
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("want no problems, got %v", ps)
	}
	d.Routes.Nodes[1].Active = "e1" // the cable into the switch, not one out of it
	if ps := Domain(d, services); !has(ps, "not one of its own cables") {
		t.Fatalf("want an active problem, got %v", ps)
	}
	d.Routes.Nodes[1].Active = ""
	d.Routes.Edges[0].Name = "in"
	if ps := Domain(d, services); !has(ps, "only a switch names its cables") {
		t.Fatalf("want a name problem, got %v", ps)
	}
}

func TestUnknownService(t *testing.T) {
	d := base()
	d.Routes.Nodes[2].ServiceID = "svc_missing"
	if ps := Domain(d, services); !has(ps, "does not exist") {
		t.Fatalf("want unknown service, got %v", ps)
	}
}

func TestUpstreamNeedsOneTarget(t *testing.T) {
	d := base()
	d.Routes.Nodes[3].ServiceID = "svc_a"
	if ps := Domain(d, services); !has(ps, "not both or neither") {
		t.Fatalf("want target problem, got %v", ps)
	}
}

func TestNoLoops(t *testing.T) {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "c1", Kind: config.NodeChaos}, config.Node{ID: "c2", Kind: config.NodeChaos})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "c1", To: "c2"}, config.Edge{ID: "y", From: "c2", To: "c1"})
	if ps := Domain(d, services); !has(ps, "loop") {
		t.Fatalf("want loop problem, got %v", ps)
	}
}

func TestEndpointsCannotSendOn(t *testing.T) {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "m", Kind: config.NodeMock, MockStatus: 200})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "a", To: "m"})
	if ps := Domain(d, services); !has(ps, "end point") {
		t.Fatalf("want end point problem, got %v", ps)
	}
}

func TestTunnelSteps(t *testing.T) {
	// A site can send all its traffic to a local tunnel, or only what a header match picks out.
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes,
		config.Node{ID: "m", Kind: config.NodeMatch, Header: "X-Dev-Route", Value: "dev"},
		config.Node{ID: "t", Kind: config.NodeTunnel, TunnelID: "tun_dev"})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "router", To: "m"}, config.Edge{ID: "y", From: "m", To: "t"})
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("router → match → tunnel is fine, got %v", ps)
	}
	d.Routes.Edges[0] = config.Edge{ID: "e1", From: "router", To: "t"}
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("router → tunnel is fine too, got %v", ps)
	}

	d = base()
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "t", Kind: config.NodeTunnel})
	if ps := Domain(d, services); !has(ps, "tunnel_id") {
		t.Fatalf("want a tunnel id, got %v", ps)
	}
}

func TestShadowCopyTargets(t *testing.T) {
	d := base()
	d.Routes.Nodes = append(d.Routes.Nodes,
		config.Node{ID: "c", Kind: config.NodeMirror, SampleRatePct: 100},
		config.Node{ID: "t", Kind: config.NodeTunnel, TunnelID: "tun_dev"})
	d.Routes.Edges = append(d.Routes.Edges, config.Edge{ID: "x", From: "router", To: "c"}, config.Edge{ID: "y", From: "c", To: "t"})
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("a copy to a local tunnel is fine, got %v", ps)
	}
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "m", Kind: config.NodeMock, MockStatus: 200})
	d.Routes.Edges[len(d.Routes.Edges)-1] = config.Edge{ID: "y", From: "c", To: "m"}
	if ps := Domain(d, services); !has(ps, "shadow copy can go to") {
		t.Fatalf("a copy to a fixed response does nothing, got %v", ps)
	}
	// Not connected yet: allowed, it just copies nothing (work in progress can be saved).
	d.Routes.Edges = d.Routes.Edges[:len(d.Routes.Edges)-1]
	if ps := Domain(d, services); len(ps) != 0 {
		t.Fatalf("an unwired copy is allowed, got %v", ps)
	}
}

func TestSiteAddresses(t *testing.T) {
	for h, want := range map[string]bool{
		"shop.example.com": true, "*.example.com": true, "203.0.113.10": true, "10.0.0.5:8080": true,
		"[::1]:8080": true, "app.localhost": true, "localhost:3000": true,
		"": false, "shop example.com": false, "10.0.0.5:http": false, "*.": false, "a.*.com": false,
	} {
		if SiteAddress(h) != want {
			t.Errorf("%q: want %v", h, want)
		}
	}
}

func TestService(t *testing.T) {
	ok := config.Service{Name: "backend-abc", URL: "http://172.16.5.153:8000", HealthPath: "/healthz", IntervalS: 10, TimeoutS: 3}
	if ps := Service(ok); len(ps) != 0 {
		t.Fatalf("want valid, got %v", ps)
	}
	bad := ok
	bad.URL = "172.16.5.153:8000"
	bad.TimeoutS = 10
	if ps := Service(bad); len(ps) != 2 {
		t.Fatalf("want 2 problems, got %v", ps)
	}
	// Docker container names and aliases often have underscores.
	docker := ok
	docker.URL = "http://ycr17_home:80"
	if ps := Service(docker); len(ps) != 0 {
		t.Fatalf("a container name with an underscore, got %v", ps)
	}
}
