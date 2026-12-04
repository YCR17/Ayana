package api

import (
	"context"
	"strings"
	"testing"

	"ayana/internal/testutil"
	"ayana/pkg/config"
)

func TestCertSecretsNeverLeave(t *testing.T) {
	e := newEnv(t, "")
	cert, key := selfSigned(t, "shop.example.com")
	d := config.Domain{Host: "shop.example.com", Cert: config.Cert{Mode: "upload", CertPEM: cert, KeyPEM: key}}
	if rec, _ := e.do("POST", "/v1/domains", d); rec.Code != 201 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	w := config.Domain{Host: "*.example.com", Cert: config.Cert{Mode: "wildcard", DNSProvider: "cloudflare", DNSToken: "cf-secret-token"}}
	if rec, _ := e.do("POST", "/v1/domains", w); rec.Code != 201 {
		t.Fatalf("create wildcard: %d %s", rec.Code, rec.Body.String())
	}

	for _, path := range []string{"/v1/domains", "/v1/domains/shop-example-com", "/v1/domains/shop-example-com/snapshots", "/v1/backup", "/v1/edge/snapshots/2", "/v1/certificates"} {
		rec, _ := e.do("GET", path, nil)
		body := rec.Body.String()
		if strings.Contains(body, "PRIVATE KEY") || strings.Contains(body, "cf-secret-token") {
			t.Fatalf("%s leaked a certificate secret", path)
		}
	}
	rec, body := e.do("GET", "/v1/domains/shop-example-com", nil)
	if c := body["cert"].(map[string]any); c["has_key"] != true || c["cert_pem"] == "" {
		t.Fatalf("the dashboard should know a key is stored: %s", rec.Body.String())
	}

	// Saving the site as the dashboard sends it back (no key) keeps the stored key.
	_, body = e.do("GET", "/v1/domains/shop-example-com", nil)
	if rec, _ := e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": body, "summary": "touch"}); rec.Code != 200 {
		t.Fatalf("save without the key: %d %s", rec.Code, rec.Body.String())
	}
	stored, _ := e.store.GetDomain(context.Background(), "shop-example-com")
	if stored.Cert.KeyPEM != key || stored.Cert.HasKey {
		t.Fatal("the stored key must survive and has_key must never be stored")
	}

	// Without -https, every certificate says so.
	rec, body = e.do("GET", "/v1/certificates", nil)
	if body["https"] != false || !strings.Contains(rec.Body.String(), `"status":"off"`) {
		t.Fatalf("certificates: %s", rec.Body.String())
	}
}

func selfSigned(t *testing.T, names ...string) (string, string) { return testutil.SelfSigned(t, names...) }
