package telemetry

import (
	"testing"
	"time"
)

func TestDomainStatsKeepTheLastMinuteForTimeAndErrors(t *testing.T) {
	h := New(100)
	base := time.Unix(1_700_000_000, 0)
	h.now = func() time.Time { return base.Add(40 * time.Second) }
	// Four requests half a minute ago, none in the last ten seconds.
	for i, status := range []int{200, 200, 200, 502} {
		h.Observe(Record{RayID: string(rune('a' + i)), Time: base.Add(time.Duration(10+i) * time.Second), DomainID: "app", Status: status, LatencyMs: float64(20 * (i + 1))})
	}
	s := h.DomainStats()["app"]
	if s.RPS != 0 {
		t.Fatalf("nothing in the last ten seconds, rps %.2f", s.RPS)
	}
	if s.P95Ms != 60 || s.ErrorPct != 25 {
		t.Fatalf("the minute should still show p95 60 and 25%% errors, got %+v", s)
	}
}

func TestServiceStats(t *testing.T) {
	h := New(100)
	base := time.Unix(1_700_000_000, 0)
	h.now = func() time.Time { return base.Add(30 * time.Second) }
	// Ten requests a few seconds apart over the last half minute, one of them a server error.
	for i := 0; i < 10; i++ {
		status := 200
		if i == 9 {
			status = 502
		}
		h.Observe(Record{RayID: string(rune('a' + i)), Time: base.Add(time.Duration(i*3) * time.Second), Service: "svc_1", Status: status, LatencyMs: float64(10 * (i + 1))})
	}
	h.Observe(Record{RayID: "z", Time: base.Add(5 * time.Second), Service: "svc_2", Status: 200, LatencyMs: 7})
	// A request no service answered (a fixed answer, the cache) counts for none.
	h.Observe(Record{RayID: "y", Time: base.Add(5 * time.Second), Status: 200, LatencyMs: 1})

	all := h.ServiceStats()
	if len(all) != 2 {
		t.Fatalf("two services answered, got %v", all)
	}
	s := all["svc_1"]
	// 10 requests over the 59 seconds it looks back on.
	if want := 10.0 / 59; s.RPS < want-0.001 || s.RPS > want+0.001 {
		t.Fatalf("rps %.4f, want %.4f", s.RPS, want)
	}
	if s.ErrorPct != 10 {
		t.Fatalf("error %% %.1f, want 10", s.ErrorPct)
	}
	if s.P95Ms != 90 {
		t.Fatalf("p95 %.1f, want 90", s.P95Ms)
	}
	if len(s.Series) == 0 {
		t.Fatal("a chart needs a series")
	}
	// Past the minute it looks back on, the service has gone quiet.
	h.now = func() time.Time { return base.Add(200 * time.Second) }
	if q := h.ServiceStats()["svc_1"]; q.RPS != 0 || q.P95Ms != 0 {
		t.Fatalf("nothing in the last minute, got %+v", q)
	}
}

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
