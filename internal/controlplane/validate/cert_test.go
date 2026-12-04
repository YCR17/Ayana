package validate

import (
	"testing"

	"ayana/internal/testutil"
	"ayana/pkg/config"
)

var SelfSigned = testutil.SelfSigned

func certSite(host string, c config.Cert) config.Domain {
	d := config.Domain{Host: host, Cert: c}
	d.Defaults()
	return d
}

func TestCertModes(t *testing.T) {
	cert, key := SelfSigned(t, "shop.example.com")
	other, otherKey := SelfSigned(t, "other.example.com")
	cases := []struct {
		name string
		d    config.Domain
		ok   bool
	}{
		{"auto for a public name", certSite("shop.example.com", config.Cert{Mode: "auto"}), true},
		{"auto for a LAN name uses the local CA", certSite("app.localhost", config.Cert{Mode: "auto"}), true},
		{"internal for an IP", certSite("10.0.0.5:8443", config.Cert{Mode: "internal"}), true},
		{"auto can't do a wildcard", certSite("*.example.com", config.Cert{Mode: "auto"}), false},
		{"wildcard with a Cloudflare token", certSite("*.example.com", config.Cert{Mode: "wildcard", DNSProvider: "cloudflare", DNSToken: "t"}), true},
		{"wildcard without a token", certSite("*.example.com", config.Cert{Mode: "wildcard", DNSProvider: "cloudflare"}), false},
		{"uploaded pair for the site", certSite("shop.example.com", config.Cert{Mode: "upload", CertPEM: cert, KeyPEM: key}), true},
		{"uploaded pair for another name", certSite("shop.example.com", config.Cert{Mode: "upload", CertPEM: other, KeyPEM: otherKey}), false},
		{"certificate with the wrong key", certSite("shop.example.com", config.Cert{Mode: "upload", CertPEM: cert, KeyPEM: otherKey}), false},
		{"unknown mode", certSite("shop.example.com", config.Cert{Mode: "magic"}), false},
	}
	for _, c := range cases {
		if got := len(Cert(c.d)) == 0; got != c.ok {
			t.Errorf("%s: ok=%v, problems %v", c.name, got, Cert(c.d))
		}
	}
}

func TestDefaultCertModes(t *testing.T) {
	for host, want := range map[string]string{"shop.example.com": "auto", "*.example.com": "wildcard", "10.0.0.5": "auto"} {
		if got := certSite(host, config.Cert{}).Cert.Mode; got != want {
			t.Errorf("%s: %s, want %s", host, got, want)
		}
	}
	d := config.Domain{Host: "shop.example.com", Access: "tunnel"}
	d.Defaults()
	if d.Cert.Mode != "none" {
		t.Errorf("behind a tunnel the certificate is the tunnel's: %s", d.Cert.Mode)
	}
}
