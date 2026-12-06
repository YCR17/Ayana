package e2e

import (
	"testing"
	"time"

	"ayana/pkg/config"
)

// The Services page's numbers come from the requests each service answered: a service that got
// traffic shows its requests per second and p95, one that did not shows nothing.
func TestServicesShowWhatTheyAnswered(t *testing.T) {
	e := newEdge(t)
	e.route([]config.Node{e.up("a", "A"), e.up("b", "B")}, []config.Edge{cable("e1", "router", "a")})

	// Only A is on the route: 60 requests go to it.
	e.many(60, 10, func(i int) req { return req{Path: "/x"} })
	// The second still filling is not counted yet.
	time.Sleep(1200 * time.Millisecond)

	type view struct {
		ID       string    `json:"id"`
		Name     string    `json:"name"`
		RPS      float64   `json:"rps"`
		P95Ms    float64   `json:"p95_ms"`
		ErrorPct float64   `json:"error_pct"`
		Series   []float64 `json:"series"`
	}
	var list []view
	e.apiJSON("GET", "/v1/services", nil, 200, &list)
	got := map[string]view{}
	for _, v := range list {
		got[v.Name] = v
	}
	a, b := got["svc-A"], got["svc-B"]
	if a.RPS <= 0 || a.P95Ms <= 0 {
		t.Fatalf("A answered 60 requests but shows rps %.3f, p95 %.3f ms", a.RPS, a.P95Ms)
	}
	// 60 requests over the minute it looks back on: about one a second.
	if a.RPS < 0.5 || a.RPS > 2 {
		t.Fatalf("A's rps %.3f is not 60 requests over a minute", a.RPS)
	}
	if len(a.Series) == 0 {
		t.Fatal("A has no series for its card's chart")
	}
	if b.RPS != 0 || b.P95Ms != 0 || b.Series == nil {
		t.Fatalf("B got nothing: want zeros and an empty list, got %+v", b)
	}
}
