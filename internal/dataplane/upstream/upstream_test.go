package upstream

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestBreakerTripsAndRecovers(t *testing.T) {
	var b breaker
	now := time.Unix(1_700_000_000, 0)
	for i := 0; i < 10; i++ {
		b.report(now, i < 6, 50, 15*time.Second) // 60% errors
	}
	if b.allow(now) {
		t.Fatal("breaker should be open at 60% errors with a 50% threshold")
	}
	later := now.Add(16 * time.Second)
	if !b.allow(later) {
		t.Fatal("after the cooldown one probe should pass")
	}
	if b.allow(later) {
		t.Fatal("only one probe at a time while half-open")
	}
	b.report(later, false, 50, 15*time.Second)
	if !b.allow(later) {
		t.Fatal("a good probe should close the breaker")
	}
}

func TestPoolHealthCheck(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(200)
			return
		}
		w.WriteHeader(404)
	}))
	defer up.Close()
	u, _ := url.Parse(up.URL)

	p := NewPool()
	defer p.Close()
	p.Sync([]Spec{{Key: "a", URL: u, HealthPath: "/healthz", Interval: time.Hour, Timeout: time.Second}}, time.Second)

	deadline := time.Now().Add(2 * time.Second)
	for p.Get("a").Health() != Healthy && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if h := p.Get("a").Health(); h != Healthy {
		t.Fatalf("want healthy, got %v", h)
	}

	// Taken out of the config: no longer listed, but still findable while it drains, so a
	// request that started on the previous routing table reaches it. Then it is gone.
	old := p.Get("a")
	p.Sync(nil, 300*time.Millisecond)
	if len(p.All()) != 0 {
		t.Fatal("a removed target is not listed any more")
	}
	if p.Get("a") != old {
		t.Fatal("a removed target stays findable while it drains")
	}
	deadline = time.Now().Add(2 * time.Second)
	for p.Get("a") != nil && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if p.Get("a") != nil {
		t.Fatal("removed target should leave the pool once drained")
	}
}
