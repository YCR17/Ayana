package router

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"ayana/pkg/config"
)

func TestForwardAuth(t *testing.T) {
	signIn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.Header().Set("Location", "https://login.example.com/")
			w.WriteHeader(http.StatusFound)
			return
		}
		w.Header().Set("X-User", "sari@"+r.Header.Get("X-Forwarded-Uri"))
	}))
	defer signIn.Close()
	rt := one(t, config.Node{Kind: config.NodeForwardAuth, Address: signIn.URL, CopyHeaders: []string{"X-User"}},
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(r.Header.Get("X-User"))) })

	if rec := from(rt, "192.0.2.1", "/a", "Authorization", "Bearer good", "X-User", "admin"); rec.Body.String() != "sari@/a" {
		t.Fatalf("the service learns who from the sign-in server, not the visitor: %d %q", rec.Code, rec.Body)
	}
	if rec := from(rt, "192.0.2.1", "/a", "X-User", "admin"); rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://login.example.com/" {
		t.Fatalf("its answer goes to the visitor: %d %v", rec.Code, rec.Header())
	}
	signIn.Close()
	if rec := from(rt, "192.0.2.1", "/a", "Authorization", "Bearer good"); rec.Code != http.StatusBadGateway {
		t.Fatalf("with nobody to ask, nobody gets in: %d", rec.Code)
	}
}

// cert makes a certificate signed by parent (nil: by itself).
func cert(t *testing.T, name string, parent *x509.Certificate, parentKey *ecdsa.PrivateKey) (*x509.Certificate, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	if parent == nil {
		tpl.IsCA, tpl.BasicConstraintsValid, tpl.KeyUsage = true, true, x509.KeyUsageCertSign
		parent, parentKey = tpl, key
	} else {
		tpl.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, parent, &key.PublicKey, parentKey)
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return c, key
}

func TestClientCert(t *testing.T) {
	ca, caKey := cert(t, "our CA", nil, nil)
	other, otherKey := cert(t, "another CA", nil, nil)
	ours, _ := cert(t, "till-1", ca, caKey)
	theirs, _ := cert(t, "till-1", other, otherKey)
	rt := one(t, config.Node{Kind: config.NodeClientCert, CAPEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Raw}))},
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(r.Header.Get(ClientCertHeader))) })
	send := func(c *x509.Certificate) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "http://shop.example.com/", nil)
		r.Header.Set(ClientCertHeader, "forged")
		if c != nil {
			r.TLS = &tls.ConnectionState{PeerCertificates: []*x509.Certificate{c}}
		}
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, r)
		return rec
	}
	if rec := send(ours); rec.Code != 200 || rec.Body.String() != "till-1" {
		t.Fatalf("our certificate: %d %q", rec.Code, rec.Body)
	}
	for name, c := range map[string]*x509.Certificate{"none": nil, "another CA's": theirs} {
		if rec := send(c); rec.Code != http.StatusForbidden {
			t.Errorf("%s: %d", name, rec.Code)
		}
	}
}
