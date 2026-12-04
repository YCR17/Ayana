package edgeguard

import (
	"net/http/httptest"
	"testing"
	"time"
)

var loopback = ParseIPList([]string{"127.0.0.0/8", "::1"})

// What cloudflared sends to a service on the same machine.
func TestResolveThroughCloudflared(t *testing.T) {
	r := httptest.NewRequest("GET", "http://shop.example.com/cart", nil)
	r.RemoteAddr = "127.0.0.1:53122"
	r.Host = "shop.example.com"
	r.Header.Set("CF-Connecting-IP", "103.47.132.18")
	r.Header.Set("X-Forwarded-For", "103.47.132.18")
	r.Header.Set("X-Forwarded-Proto", "https")
	r.Header.Set("CF-IPCountry", "id")
	r.Header.Set("CF-Ray", "8f2c1a07d4e9b3c6-SIN")

	o := Resolve(r, loopback)
	if !o.ViaProxy || o.ClientIP != "103.47.132.18" || o.Scheme != "https" || o.Host != "shop.example.com" || o.Country != "ID" || o.CFRay == "" {
		t.Fatalf("through cloudflared: %+v", o)
	}
}

func TestSpoofedHeadersIgnored(t *testing.T) {
	r := httptest.NewRequest("GET", "http://shop.example.com/", nil)
	r.RemoteAddr = "45.148.10.240:41000" // straight from the internet
	r.Header.Set("CF-Connecting-IP", "1.2.3.4")
	r.Header.Set("X-Forwarded-For", "1.2.3.4")
	r.Header.Set("X-Forwarded-Proto", "https")
	r.Header.Set("CF-IPCountry", "US")
	r.Header.Set("X-Forwarded-Host", "admin.internal")

	o := Resolve(r, loopback)
	if o.ViaProxy || o.ClientIP != "45.148.10.240" || o.Scheme != "http" || o.Country != "" || o.Host != "shop.example.com" {
		t.Fatalf("untrusted peer must not set any of these: %+v", o)
	}
}

// A client on the same machine is trusted but forwards nothing: it is a visitor, not a proxy.
func TestLocalClientIsNotAProxy(t *testing.T) {
	r := httptest.NewRequest("GET", "http://shop.example.com/", nil)
	r.RemoteAddr = "127.0.0.1:50000"
	if o := Resolve(r, loopback); o.ViaProxy || o.ClientIP != "127.0.0.1" {
		t.Fatalf("local client: %+v", o)
	}
}

func TestForwardedForChain(t *testing.T) {
	r := httptest.NewRequest("GET", "http://x/", nil)
	r.RemoteAddr = "127.0.0.1:1"
	// visitor, then a second proxy we also trust
	r.Header.Set("X-Forwarded-For", "9.9.9.9, 203.0.113.7, 127.0.0.1")
	trusted := ParseIPList([]string{"127.0.0.0/8", "203.0.113.0/24"})
	if o := Resolve(r, trusted); o.ClientIP != "9.9.9.9" {
		t.Fatalf("want the first untrusted hop from the right, got %s", o.ClientIP)
	}
}

func TestLoopbackHost(t *testing.T) {
	for h, want := range map[string]bool{"localhost": true, "127.0.0.1:8080": true, "[::1]": true, "app.localhost": false, "shop.example.com": false} {
		if IsLoopbackHost(h) != want {
			t.Fatalf("%s: want %v", h, want)
		}
	}
}

func TestLimiter(t *testing.T) {
	l := NewLimiter(1, 2)
	now := time.Unix(1_700_000_000, 0)
	if !l.Allow("a", now) || !l.Allow("a", now) || l.Allow("a", now) {
		t.Fatal("burst of 2, then limited")
	}
	if !l.Allow("b", now) {
		t.Fatal("other keys have their own bucket")
	}
}
