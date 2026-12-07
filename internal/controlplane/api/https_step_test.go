package api

import (
	"strings"
	"testing"

	"ayana/pkg/config"
)

// HTTPS is a step: a site from before gets one, and taking it off leaves the site plain HTTP.
func TestHTTPSIsAStep(t *testing.T) {
	d := config.Domain{ID: "a", Host: "shop.example.com", Access: "direct", Cert: config.Cert{Mode: "auto"}}
	d.Defaults()
	if got := strings.Join(d.Routes.Front(), ">"); got != "https" || !d.HTTPS() || d.CertMode() != "auto" {
		t.Fatalf("a site with a certificate gets the step: front %q, https %v", got, d.HTTPS())
	}

	// Taken off: no HTTPS, it is not put back on the next save, and the certificate choice stays.
	d.Routes.Nodes, d.Routes.Edges = []config.Node{{ID: "router", Kind: config.NodeRouter}}, []config.Edge{}
	d.Defaults()
	if d.HTTPS() || d.CertMode() != "none" || d.Cert.Mode != "auto" || len(d.Routes.Nodes) != 1 {
		t.Fatalf("a site without the step is plain HTTP: https %v, mode %s, %d nodes", d.HTTPS(), d.Cert.Mode, len(d.Routes.Nodes))
	}

	// Switched off counts the same as taken off.
	d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "https", Kind: config.NodeHTTPS, State: config.StatePass})
	d.Routes.Edges = []config.Edge{{ID: "e", From: "https", To: "router"}}
	if d.HTTPS() {
		t.Fatal("a step that is off gives no HTTPS")
	}

	// A step with no cable into it does nothing, even when one still leads out of it to a
	// router the site's cable no longer goes through.
	d.Routes.Nodes = []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "https", Kind: config.NodeHTTPS}, {ID: "clean", Kind: config.NodeClean}}
	d.Routes.Edges = []config.Edge{{ID: "e", From: "https", To: "router"}}
	d.Routes.Entry = "clean"
	if d.HTTPS() {
		t.Fatal("a step the site's cable does not reach gives no HTTPS")
	}

	// A tunnel site never had a certificate here: it gets no step, and one put on it earlier
	// by itself comes off. One added on the map (a longer id) stays.
	tun := config.Domain{ID: "c", Host: "old.example.com", Access: "tunnel"}
	tun.Defaults()
	if tun.HTTPS() || len(tun.Routes.Nodes) != 1 {
		t.Fatal("a tunnel site gets no step")
	}
	tun.Routes.Nodes = append(tun.Routes.Nodes, config.Node{ID: "https", Kind: config.NodeHTTPS})
	tun.Routes.Edges = []config.Edge{{ID: "e", From: "https", To: "router"}}
	if !tun.DropAutoHTTPS() || len(tun.Routes.Nodes) != 1 || len(tun.Routes.Edges) != 0 {
		t.Fatalf("the step put on by itself comes off: %+v", tun.Routes)
	}
	tun.Routes.Nodes = append(tun.Routes.Nodes, config.Node{ID: "https-k3j9qa", Kind: config.NodeHTTPS})
	if tun.DropAutoHTTPS() {
		t.Fatal("a step added by hand stays")
	}

	// A site chosen without a certificate has no step, and one added to it asks for one.
	p := config.Domain{ID: "b", Host: "lan.example.com", Access: "direct", Cert: config.Cert{Mode: "none"}}
	p.Defaults()
	if p.HTTPS() || len(p.Routes.Nodes) != 1 {
		t.Fatal("no certificate, no step")
	}
	p.Routes.Nodes = append(p.Routes.Nodes, config.Node{ID: "https", Kind: config.NodeHTTPS})
	p.Routes.Edges = []config.Edge{{ID: "e", From: "https", To: "router"}}
	p.Defaults()
	if p.CertMode() != "auto" {
		t.Fatalf("the step asks for a certificate: %s", p.CertMode())
	}
}
