package telemetry

import (
	"fmt"
	"testing"
	"time"
)

func TestChecksAndMinutes(t *testing.T) {
	h := New(100)
	now := time.Unix(1_000_000, 0)
	h.now = func() time.Time { return now }

	for i := 0; i < 5; i++ {
		h.Observe(Record{RayID: fmt.Sprint("r", i), Time: now.Add(-2 * time.Second), DomainID: "a", Status: 429, Blocked: "rate_limit"})
	}
	h.Observe(Record{RayID: "c", Time: now.Add(-2 * time.Second), DomainID: "a", Status: 200, Cache: "HIT", Sanitized: true, Edges: []string{"e1"}})
	st := h.DomainStats()["a"]
	if st.Checks["rate_limit"] != 5 || st.Checks["cache_hit"] != 1 || st.Checks["cleaned"] != 1 || st.Checks["waf"] != 0 {
		t.Fatalf("checks: %v", st.Checks)
	}

	// A minute back: it is the last whole minute of the replay, for the site and the cable.
	h.Observe(Record{RayID: "m", Time: now.Add(-61 * time.Second), DomainID: "a", Status: 500, Edges: []string{"e1"}})
	tr := h.History()
	if len(tr.Minutes) != 60 || tr.Sites["a"].RPS[59] != 1.0/60 || tr.Sites["a"].ErrorPct[59] != 100 || tr.Edges["a"]["e1"].RPS[59] != 1.0/60 {
		t.Fatalf("history: %+v %+v", tr.Sites["a"], tr.Edges["a"])
	}
	if got := h.Through("a", "e1", 10); len(got) != 2 || got[0].RayID != "m" {
		t.Fatalf("through e1: %+v", got)
	}
}
