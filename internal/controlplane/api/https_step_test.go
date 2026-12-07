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
