package router

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"ayana/pkg/config"
)

func TestCanaryLevels(t *testing.T) {
	now := time.Now()
	s := &canaryState{since: now}
	s.advance(now.Add(time.Hour), time.Minute)
	if s.percent() != 5 {
		t.Fatal("no traffic, no promotion")
	}
	for _, want := range []int{25, 50, 100, 100} {
		for range canaryEnough {
			s.judge(false, time.Millisecond, 5, 100)
		}
		now = now.Add(2 * time.Minute)
		s.advance(now, time.Minute)
		if s.percent() != want {
			t.Fatalf("level %d, want %d", s.percent(), want)
		}
	}
	for range canaryEnough {
		s.judge(false, time.Second, 5, 100)
	}
	if s.percent() != 0 || s.rolled == "" {
		t.Fatalf("slow answers send it back: %d %q", s.percent(), s.rolled)
	}
}

func TestCanaryRollsBack(t *testing.T) {
	oldSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("old")) }))
	t.Cleanup(oldSrv.Close)
	newSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) }))
	t.Cleanup(newSrv.Close)
	half, rest := 50, 50
	e2, e3 := edge("e2", "st", "a"), edge("e3", "st", "b")
	e2.Weight, e3.Weight = &half, &rest
	rt, _ := setup(t, graph([]config.Node{{ID: "st", Kind: config.NodeSplitter, Canary: "e3"}, {ID: "a", Kind: config.NodeUpstream, Address: oldSrv.URL}, {ID: "b", Kind: config.NodeUpstream, Address: newSrv.URL}},
		edge("e1", "router", "st"), e2, e3))
	var site string
	for _, s := range rt.table.Load().hosts {
		site = s.d.ID
	}
	for range 2000 {
		if rec := from(rt, "192.0.2.1", "/"); rec.Code != 200 || rec.Body.String() != "old" {
			t.Fatalf("visitors never see the new branch's failure: %d %q", rec.Code, rec.Body)
		}
		if rt.Canary(site, "st", "e3").State == "rolled_back" {
			break
		}
	}
	got := rt.Canary(site, "st", "e3")
	if got.State != "rolled_back" || got.Percent != 0 {
		t.Fatalf("it goes back: %+v", got)
	}
	rt.RestartCanary(site, "st", "e3")
	if got := rt.Canary(site, "st", "e3"); got.State != "running" || got.Percent != 5 {
		t.Fatalf("and can start over: %+v", got)
	}
}
