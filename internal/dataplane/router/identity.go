package router

import (
	"context"
	"crypto/x509"
	"io"
	"net/http"
	"time"
)

/* Steps that ask who is calling: your own sign-in server, or the certificate the caller holds. */

var askClient = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// Headers of the visitor's request that are about that one connection, not about who they are.
var notForAsking = []string{"Connection", "Keep-Alive", "Upgrade", "Te", "Trailer", "Transfer-Encoding", "Content-Length", "Content-Type", "Proxy-Authorization"}

// forwardAuthStep asks the sign-in server before letting a request on. A 2xx lets it through,
// with the headers named in CopyHeaders taken from the answer; anything else (a 401, a redirect
// to a sign-in page) goes back to the visitor as it is.
func (rt *Router) forwardAuthStep(x *exchange, n *node, retryable bool) bool {
	ctx, cancel := context.WithTimeout(x.r.Context(), 10*time.Second)
	defer cancel()
	ask, err := http.NewRequestWithContext(ctx, http.MethodGet, n.cfg.Address, nil)
	if err != nil {
		rt.fail(x, http.StatusBadGateway, "auth_unreachable")
		return false
	}
	ask.Header = x.r.Header.Clone()
	for _, h := range notForAsking {
		ask.Header.Del(h)
	}
	ask.Header.Set("X-Forwarded-Method", x.r.Method)
	ask.Header.Set("X-Forwarded-Proto", x.origin.Scheme)
	ask.Header.Set("X-Forwarded-Host", x.origin.Host)
	ask.Header.Set("X-Forwarded-Uri", x.r.URL.RequestURI())
	ask.Header.Set("X-Forwarded-For", x.rec.ClientIP)
	rt.markHop(ask.Header, x.hops)

	res, err := askClient.Do(ask)
	if err != nil {
		x.rec.Blocked = "auth"
		rt.fail(x, http.StatusBadGateway, "auth_unreachable") // closed, never open
		return false
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		x.rec.Blocked = "auth"
		h := x.w.Header()
		for _, k := range []string{"Content-Type", "Location", "Set-Cookie", "Www-Authenticate", "Cache-Control"} {
			for _, v := range res.Header.Values(k) {
				h.Add(k, v)
			}
		}
		x.w.WriteHeader(res.StatusCode)
		_, _ = io.Copy(x.w, io.LimitReader(res.Body, 1<<20))
		return false
	}
	orig := x.r
	defer func() { x.r = orig }()
	r := orig.Clone(orig.Context())
	for _, k := range n.cfg.CopyHeaders {
		r.Header.Del(k) // never the visitor's own word for who they are
		for _, v := range res.Header.Values(k) {
			r.Header.Add(k, v)
		}
	}
	x.r = r
	return rt.next(x, n, retryable)
}

// ClientCertHeader tells the service whose certificate came in.
const ClientCertHeader = "X-Ayana-Client-Cert"

// clientCertStep lets through only callers who hold a certificate signed by the step's CA.
func (rt *Router) clientCertStep(x *exchange, n *node, retryable bool) bool {
	t := x.r.TLS
	if t == nil || len(t.PeerCertificates) == 0 || n.roots == nil {
		return rt.refuse(x, "certificate", "client_certificate_required")
	}
	between := x509.NewCertPool()
	for _, c := range t.PeerCertificates[1:] {
		between.AddCert(c)
	}
	leaf := t.PeerCertificates[0]
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: n.roots, Intermediates: between, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
		return rt.refuse(x, "certificate", "client_certificate_rejected")
	}
	orig := x.r
	defer func() { x.r = orig }()
	r := orig.Clone(orig.Context())
	r.Header.Set(ClientCertHeader, leaf.Subject.CommonName)
	x.r = r
	return rt.next(x, n, retryable)
}
