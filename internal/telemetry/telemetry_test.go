package telemetry

import (
	"testing"
	"time"
)

func TestRingAndStats(t *testing.T) {
	h := New(3)
	base := time.Unix(1_700_000_000, 0)
	h.now = func() time.Time { return base.Add(5 * time.Second) }

	for i := 0; i < 5; i++ {
		status := 200
		if i == 4 {
			status = 502
		}
		h.Observe(Record{RayID: string(rune('a' + i)), Time: base.Add(time.Duration(i) * time.Second), DomainID: "app", Status: status, LatencyMs: float64(10 * (i + 1)), Edges: []string{"e1"}})
	}

	recent := h.Recent("app", 10)
	if len(recent) != 3 || recent[0].RayID != "e" {
		t.Fatalf("ring should keep the last 3, newest first: %+v", recent)
	}
	if _, ok := h.Find("a"); ok {
		t.Fatal("oldest record should have been overwritten")
	}

	s := h.DomainStats()["app"]
	if s.RPS != 0.5 || s.ErrorPct != 20 || s.P95Ms != 40 {
		t.Fatalf("unexpected stats %+v", s)
	}
	if e := h.EdgeStats("app")["e1"]; e.RPS != 0.5 {
		t.Fatalf("edge stats %+v", e)
	}
}
