package router

import (
	"net/http"
	"testing"
	"time"

	"ayana/pkg/config"
)

// A switch sends every request down the one cable picked, and nowhere when none is.
func TestSwitchSchedule(t *testing.T) {
	n := &node{cfg: config.Node{ID: "s", Kind: config.NodeSwitch, Active: "day", Schedule: []config.SwitchTime{{Exit: "night", From: "22:00", To: "06:00"}}}}
	prepare(n, prep{})
	n.out = []*link{{id: "day"}, {id: "night"}}
	for at, want := range map[int]string{12: "day", 23: "night", 5: "night", 6: "day"} {
		if got := activeOf(n, time.Date(2026, 1, 5, at, 0, 0, 0, time.UTC)).id; got != want {
			t.Errorf("at %d:00 the switch takes %q, want %q", at, got, want)
		}
	}
}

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
