package router

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ayana/pkg/config"
)

func TestLoopBackToTheSameEdge(t *testing.T) {
	b := backend(t, "b-backend", 200, nil)
	defer b.Close()
	rt, _ := setup(t, config.Domain{ID: "x", Host: "x.example"})
	edge := httptest.NewServer(rt)
	defer edge.Close()

	upTo := func(id, host, svcID string) config.Domain {
		d := config.Domain{ID: id, Host: host, Routes: config.RouteGraph{
			Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, ServiceID: svcID}},
			Edges: []config.Edge{{ID: "e1", From: "router", To: "u"}},
		}}
		d.Defaults()
		return d
	}
	self := svc("svc_self", edge.URL)   // a.example is sent back to this same edge: a loop
	chain := svc("svc_chain", edge.URL) // c.example passes through the edge once more, to b
	chain.HostHeader = "b.example"      // …as b.example: a chain, not a loop
	backendSvc := svc("svc_b", b.URL)   // b.example's real app
	// The edge's own address answers health checks ("Coming soon"), as an edge's public domain
	// does: so the services pointing at it count as healthy and the loop really happens.
	own := config.Domain{ID: "own", Host: "127.0.0.1"}
	own.Defaults()
	rt.Swap([]config.Domain{own, upTo("a", "a.example", "svc_self"), upTo("b", "b.example", "svc_b"), upTo("c", "c.example", "svc_chain")},
		[]config.Service{self, chain, backendSvc})
	// Coming back from a trusted proxy address (127.0.0.1 by default), the edge believes the
	// X-Forwarded-Host it set itself, so any pass back lands on the same site: a loop, caught.
	// From an untrusted one it reads Host, and a rewritten Host makes a real chain to another
	// site, which one pass back must allow. Test that case: nobody trusted.
	rt.SetTrusted(nil)

	call := func(host string, hdr ...string) (int, string) {
		req, _ := http.NewRequest("GET", edge.URL+"/", nil)
		req.Host = host
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Set(hdr[i], hdr[i+1])
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}

	if code, body := call("a.example"); code != http.StatusLoopDetected || !strings.Contains(body, "loop_detected") {
		t.Fatalf("a site pointing back at the edge: %d %s", code, body)
	}
	if code, body := call("c.example"); code != 200 || !strings.Contains(body, "b-backend") {
		t.Fatalf("one pass back through the edge, to another site: %d %s", code, body)
	}
	// A visitor can't make a request look looped: they don't know the edge's token.
	if code, body := call("b.example", HopHeader, "0123456789abcdef:9"); code != 200 || !strings.Contains(body, "b-backend") {
		t.Fatalf("a made-up mark: %d %s", code, body)
	}
	// Test connection's probe gets 508 at once from this edge, so it can say "that is this edge".
	k, v := rt.LoopProbe()
	if code, _ := call("b.example", k, v); code != http.StatusLoopDetected {
		t.Fatalf("probe: %d", code)
	}
}

func TestMarkHopKeepsOtherEdges(t *testing.T) {
	rt := &Router{loopToken: "mine"}
	h := http.Header{}
	h.Add(HopHeader, "theirs:1")
	rt.markHop(h, rt.hopsSeen(h))
	if got := strings.Join(h.Values(HopHeader), ","); got != "theirs:1,mine:1" {
		t.Fatalf("first pass: %s", got)
	}
	rt.markHop(h, rt.hopsSeen(h))
	if got := strings.Join(h.Values(HopHeader), ","); got != "theirs:1,mine:2" || rt.hopsSeen(h) != 2 {
		t.Fatalf("second pass: %s", got)
	}
}
