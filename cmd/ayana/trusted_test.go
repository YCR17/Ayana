package main

import (
	"net/http/httptest"
	"slices"
	"testing"

	"ayana/internal/dataplane/edgeguard"
)

// Behind a tunnel or Traefik on a Docker network, the connection comes from a private address
// (10.0.1.38) and the visitor is in the headers: it is the visitor that must be recorded.
func TestPrivateNetworksAreBelievedByDefault(t *testing.T) {
	list := edgeguard.ParseIPList(trustedProxies([]string{"127.0.0.0/8", "::1"}, true))

	r := httptest.NewRequest("GET", "http://shop.example.com/", nil)
	r.RemoteAddr = "10.0.1.38:41000"
	r.Header.Set("CF-Connecting-IP", "203.0.113.9")
	r.Header.Set("X-Forwarded-Proto", "https")
	o := edgeguard.Resolve(r, list)
	if o.ClientIP != "203.0.113.9" || !o.ViaProxy || o.Scheme != "https" {
		t.Fatalf("the visitor, not the tunnel: %+v", o)
	}

	// Traefik in front: the visitor is the last address in X-Forwarded-For that is not ours.
	r = httptest.NewRequest("GET", "http://shop.example.com/", nil)
	r.RemoteAddr = "172.18.0.5:41000"
	r.Header.Set("X-Forwarded-For", "198.51.100.4, 172.18.0.2")
	if got := edgeguard.Resolve(r, list).ClientIP; got != "198.51.100.4" {
		t.Fatalf("through Traefik: %s", got)
	}

	// Somebody on the internet still can't say who they are.
	r = httptest.NewRequest("GET", "http://shop.example.com/", nil)
	r.RemoteAddr = "198.51.100.77:5000"
	r.Header.Set("CF-Connecting-IP", "10.9.9.9")
	r.Header.Set("X-Forwarded-For", "10.9.9.9")
	if o := edgeguard.Resolve(r, list); o.ClientIP != "198.51.100.77" || o.ViaProxy {
		t.Fatalf("a public address is never believed: %+v", o)
	}
}

func TestPrivateNetworksCanBeSwitchedOff(t *testing.T) {
	got := trustedProxies([]string{"127.0.0.0/8", "::1"}, false)
	if !slices.Equal(got, []string{"127.0.0.0/8", "::1"}) {
		t.Fatalf("only what was asked for: %v", got)
	}
	list := edgeguard.ParseIPList(got)
	r := httptest.NewRequest("GET", "http://shop.example.com/", nil)
	r.RemoteAddr = "10.0.1.38:41000"
	r.Header.Set("CF-Connecting-IP", "203.0.113.9")
	if o := edgeguard.Resolve(r, list); o.ClientIP != "10.0.1.38" {
		t.Fatalf("strict: the tunnel's own address, got %s", o.ClientIP)
	}
}

func TestTrustedProxiesHasNoDuplicates(t *testing.T) {
	got := trustedProxies([]string{"10.0.0.0/8", "203.0.113.5"}, true)
	n := 0
	for _, e := range got {
		if e == "10.0.0.0/8" {
			n++
		}
	}
	if n != 1 || !slices.Contains(got, "203.0.113.5") || !slices.Contains(got, "fc00::/7") {
		t.Fatalf("got %v", got)
	}
}
