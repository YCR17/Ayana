package upstream

import (
	"context"
	"net"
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

// A port that takes the connection and hangs up without a word, as a WebSocket-only listener
// does with a plain GET: the HTTP check calls it down, the port-only check calls it healthy.
func TestPortOnlyHealthCheck(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	u, _ := url.Parse("http://" + ln.Addr().String())

	p := NewPool()
	defer p.Close()
	p.Sync([]Spec{
		{Key: "http", URL: u, HealthPath: "/healthz", Interval: time.Hour, Timeout: time.Second},
		{Key: "tcp", URL: u, HealthPath: "/healthz", HealthTCP: true, Interval: time.Hour, Timeout: time.Second},
	}, time.Second)

	deadline := time.Now().Add(2 * time.Second)
	for (p.Get("http").Health() == Unknown || p.Get("tcp").Health() == Unknown) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if h := p.Get("http").Health(); h != Down {
		t.Fatalf("plain HTTP on a socket that hangs up: want down, got %v", h)
	}
	if h := p.Get("tcp").Health(); h != Healthy {
		t.Fatalf("port only: want healthy, got %v", h)
	}
	if !p.Get("tcp").Available(time.Now()) {
		t.Fatal("a port-only service that connects must take traffic")
	}

	// Nothing listening any more: down.
	ln.Close()
	if _, err := ProbeTCP(context.Background(), u, time.Second); err == nil {
		t.Fatal("a closed port must fail the port check")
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
