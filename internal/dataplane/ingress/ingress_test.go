package ingress

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"ayana/pkg/config"
)

func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

func selfSigned(t *testing.T) *tls.Certificate {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Error(err)
		return &tls.Certificate{}
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Error(err)
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func site(id, host, mode string) config.Domain {
	d := config.Domain{ID: id, Host: host, Cert: config.Cert{Mode: mode}}
	d.Defaults()
	return d
}

func TestDocumentPicksIssuers(t *testing.T) {
	in := New(Config{HTTPAddr: "127.0.0.1:8080", HTTPSAddr: "127.0.0.1:8443", DataDir: t.TempDir(), Email: "ops@example.com", Log: slog.New(slog.NewTextHandler(io.Discard, nil))}, http.NotFoundHandler())
	wild := site("w", "*.example.com", "wildcard")
	wild.Cert.DNSProvider, wild.Cert.DNSToken = "cloudflare", "cf-token"
	strict := site("s", "secure.example.com", "auto")
	strict.Pipeline.TLS.MinVersion = "1.3"
	sites := []config.Domain{
		site("a", "shop.example.com", "auto"),
		site("b", "app.localhost", "auto"), // not public: local CA
		site("c", "10.0.0.5:8443", "internal"),
		wild, strict,
		site("t", "tunnel.example.com", "none"),
	}
	b, key, err := in.document(sites)
	if err != nil {
		t.Fatal(err)
	}
	doc := string(b)
	for _, want := range []string{
		`"shop.example.com"`, `"app.localhost"`, `"10.0.0.5"`, `"*.example.com"`,
		`"module":"internal"`, `"ca":"https://acme.zerossl.com/v2/DV90"`, `"api_token":"cf-token"`,
		`"protocol_min":"tls1.3"`, `"handler":"ayana"`, `"disable_redirects":true`, `"install_trust":false`, `"disabled":true`,
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("config is missing %s", want)
		}
	}
	if strings.Contains(doc, "tunnel.example.com") {
		t.Error("a site without a certificate must not be managed")
	}
	var parsed map[string]any
	if err := json.Unmarshal(b, &parsed); err != nil {
		t.Fatal(err)
	}
	// Route changes don't touch TLS: same certificate settings, same key, no reload.
	sites[0].Routes.Nodes = append(sites[0].Routes.Nodes, config.Node{ID: "u", Kind: config.NodeUpstream, Address: "http://10.0.0.9"})
	if _, key2, _ := in.document(sites); key2 != key {
		t.Fatal("a route change must not change the TLS settings")
	}
	sites[0].Cert.Mode = "internal"
	if _, key3, _ := in.document(sites); key3 == key {
		t.Fatal("a certificate change must change the TLS settings")
	}
}

// Starts Caddy for real with Ayana's local CA and makes an HTTPS request through it.
func TestHTTPSWithLocalCA(t *testing.T) {
	if testing.Short() {
		t.Skip("starts Caddy")
	}
	httpAddr, httpsAddr := freeAddr(t), freeAddr(t)
	var gotTLS bool
	var shown int // certificates the visitor showed
	// A client-certificate step on the site: Caddy must ask the visitor for one.
	app := func() config.Domain {
		d := site("app", "app.localhost", "auto")
		d.Routes.Nodes = append(d.Routes.Nodes, config.Node{ID: "cc", Kind: config.NodeClientCert})
		return d
	}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTLS = r.TLS != nil
		if r.TLS != nil {
			shown = len(r.TLS.PeerCertificates)
		}
		io.WriteString(w, "hello over "+r.Proto)
	})
	in := New(Config{HTTPAddr: httpAddr, HTTPSAddr: httpsAddr, DataDir: t.TempDir(), Log: slog.New(slog.NewTextHandler(io.Discard, nil))}, h)
	t.Cleanup(func() { _ = in.Stop() })

	if err := in.Apply([]config.Domain{app()}); err != nil {
		t.Fatal(err)
	}
	if !in.Running() {
		t.Fatal("caddy is not running")
	}

	// The local CA signs in the background; wait for the certificate and the root.
	var root []byte
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		st := in.Certificates([]config.Domain{site("app", "app.localhost", "auto")})[0]
		if r, err := in.LocalCA(); err == nil && st.Status == "active" {
			root = r
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if root == nil {
		t.Fatalf("no certificate: %+v", in.Certificates([]config.Domain{site("app", "app.localhost", "auto")}))
	}

	// Trust only Ayana's root, as a visitor who installed it would.
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(root) {
		t.Fatal("the local CA root is not PEM")
	}
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{RootCAs: pool, GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) {
			return selfSigned(t), nil
		}},
		ForceAttemptHTTP2: true,
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, httpsAddr)
		},
	}}
	resp, err := client.Get("https://app.localhost/")
	if err != nil {
		t.Fatalf("https: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(string(body), "hello over HTTP/2") || !gotTLS {
		t.Fatalf("https answer: %d %q tls=%v", resp.StatusCode, body, gotTLS)
	}
	if shown != 1 {
		t.Errorf("the visitor's certificate reaches the handler: %d", shown)
	}
	if resp.Header.Get("Alt-Svc") == "" {
		t.Error("HTTP/3 should be advertised")
	}

	// Renewing by hand serves a new certificate, though the old one was nowhere near due.
	serial := func() string {
		client.CloseIdleConnections()
		r, err := client.Get("https://app.localhost/")
		if err != nil {
			return ""
		}
		r.Body.Close()
		return r.TLS.PeerCertificates[0].SerialNumber.String()
	}
	before := serial()
	sites := []config.Domain{app()}
	if err := in.Renew(context.Background(), sites, "app"); err != nil {
		t.Fatalf("renew: %v", err)
	}
	after := ""
	for deadline = time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if after = serial(); after != "" && after != before {
			break
		}
	}
	if before == "" || after == "" || after == before {
		t.Fatalf("renewal did not change the certificate served: before %q, after %q", before, after)
	}
	if err := in.Renew(context.Background(), []config.Domain{site("t", "tunnel.example.com", "none")}, "t"); err != ErrNothingToRenew {
		t.Fatalf("a site without a certificate: %v", err)
	}

	// The plain port still reaches the router (tunnels, redirects, ACME challenges).
	req, _ := http.NewRequest("GET", "http://"+httpAddr+"/", nil)
	req.Host = "app.localhost"
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("http: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || gotTLS {
		t.Fatalf("http answer: %d tls=%v", resp.StatusCode, gotTLS)
	}
}
