package router

import (
	"net/http"
	"testing"

	"ayana/pkg/config"
)

// A switch sends every request down the one cable picked, and nowhere when none is.
func TestSwitch(t *testing.T) {
	a, _ := who(t, "a", 200)
	b, _ := who(t, "b", 200)
	for _, c := range []struct {
		active, state string
		status        int
		body          string
	}{
		{active: "e2", status: http.StatusOK, body: "a"},
		{active: "e3", status: http.StatusOK, body: "b"},
		{active: "e3", state: config.StatePass, status: http.StatusOK, body: "b"},
		{active: "e3", state: config.StateBlock, status: http.StatusServiceUnavailable},
		{active: "", status: http.StatusBadGateway},
		{active: "gone", status: http.StatusBadGateway},
	} {
		rt, _ := setup(t, graph([]config.Node{
			{ID: "sw", Kind: config.NodeSwitch, Active: c.active, State: c.state},
			{ID: "ua", Kind: config.NodeUpstream, Address: a.URL},
			{ID: "ub", Kind: config.NodeUpstream, Address: b.URL},
		}, edge("e1", "router", "sw"), edge("e2", "sw", "ua"), edge("e3", "sw", "ub")))
		for range 5 {
			rec := from(rt, "192.0.2.1", "/")
			if rec.Code != c.status || c.body != "" && rec.Body.String() != c.body {
				t.Fatalf("active %q state %q: %d %q, want %d %q", c.active, c.state, rec.Code, rec.Body.String(), c.status, c.body)
			}
		}
	}
}
