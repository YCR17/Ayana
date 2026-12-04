package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"

	"ayana/pkg/config"
)

/*
  JWT checks for the site login wall: the token's signature is verified against the issuer's
  published keys (JWKS), then expiry, not-before, issuer and audience. RS*, PS*, ES* and EdDSA
  are accepted; "none" and HMAC never are (an edge cannot hold a shared secret per visitor).
  Keys are cached per JWKS URL for 10 minutes, refreshed once early when a token names a key
  the cache doesn't have (the issuer rotated).
*/

const jwksTTL = 10 * time.Minute

type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Alg string `json:"alg"`
	Use string `json:"use"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type keySet struct {
	keys    map[string]crypto.PublicKey // by kid; "" when the set has a single key without kid
	fetched time.Time
}

// JWKSCache fetches and keeps issuers' public keys.
type JWKSCache struct {
	Client *http.Client
	mu     sync.Mutex
	sets   map[string]*keySet
}

// DefaultJWKS is the cache the login wall uses.
var DefaultJWKS = &JWKSCache{Client: &http.Client{Timeout: 5 * time.Second}}

func b64(s string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "="))
}

func (k jwk) public() (crypto.PublicKey, error) {
	switch k.Kty {
	case "RSA":
		n, err := b64(k.N)
		if err != nil {
			return nil, err
		}
		e, err := b64(k.E)
		if err != nil {
			return nil, err
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}, nil
	case "EC":
		var curve elliptic.Curve
		switch k.Crv {
		case "P-256":
			curve = elliptic.P256()
		case "P-384":
			curve = elliptic.P384()
		case "P-521":
			curve = elliptic.P521()
		default:
			return nil, fmt.Errorf("curve %s", k.Crv)
		}
		x, err := b64(k.X)
		if err != nil {
			return nil, err
		}
		y, err := b64(k.Y)
		if err != nil {
			return nil, err
		}
		return &ecdsa.PublicKey{Curve: curve, X: new(big.Int).SetBytes(x), Y: new(big.Int).SetBytes(y)}, nil
	case "OKP":
		if k.Crv != "Ed25519" {
			return nil, fmt.Errorf("curve %s", k.Crv)
		}
		x, err := b64(k.X)
		if err != nil {
			return nil, err
		}
		return ed25519.PublicKey(x), nil
	}
	return nil, fmt.Errorf("key type %s", k.Kty)
}

func (c *JWKSCache) fetch(ctx context.Context, url string) (*keySet, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("jwks %s: %s", url, resp.Status)
	}
	var doc struct {
		Keys []jwk `json:"keys"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&doc); err != nil {
		return nil, err
	}
	ks := &keySet{keys: map[string]crypto.PublicKey{}, fetched: time.Now()}
	for _, k := range doc.Keys {
		if k.Use != "" && k.Use != "sig" {
			continue
		}
		if pub, err := k.public(); err == nil {
			ks.keys[k.Kid] = pub
		}
	}
	if len(ks.keys) == 0 {
		return nil, errors.New("jwks has no usable signing keys")
	}
	return ks, nil
}

// key returns the public key for kid, fetching the set when it is missing or stale.
func (c *JWKSCache) key(ctx context.Context, url, kid string) (crypto.PublicKey, error) {
	c.mu.Lock()
	if c.sets == nil {
		c.sets = map[string]*keySet{}
	}
	ks := c.sets[url]
	c.mu.Unlock()

	find := func(ks *keySet) crypto.PublicKey {
		if ks == nil {
			return nil
		}
		if k, ok := ks.keys[kid]; ok {
			return k
		}
		if kid == "" && len(ks.keys) == 1 {
			for _, k := range ks.keys {
				return k
			}
		}
		return nil
	}
	fresh := ks != nil && time.Since(ks.fetched) < jwksTTL
	if k := find(ks); k != nil && fresh {
		return k, nil
	}
	// Missing or stale: refetch, but not more than every 30 s for an unknown kid.
	if ks != nil && fresh && time.Since(ks.fetched) < 30*time.Second {
		return nil, errors.New("unknown key id")
	}
	next, err := c.fetch(ctx, url)
	if err != nil {
		if k := find(ks); k != nil {
			return k, nil // the issuer is down: keep trusting the keys we had
		}
		return nil, err
	}
	c.mu.Lock()
	c.sets[url] = next
	c.mu.Unlock()
	if k := find(next); k != nil {
		return k, nil
	}
	return nil, errors.New("unknown key id")
}

func hasher(alg string) (crypto.Hash, func() hash.Hash) {
	switch alg[2:] {
	case "256":
		return crypto.SHA256, sha256.New
	case "384":
		return crypto.SHA384, sha512.New384
	case "512":
		return crypto.SHA512, sha512.New
	}
	return 0, nil
}

func verify(alg string, pub crypto.PublicKey, signed, sig []byte) error {
	if alg == "EdDSA" {
		k, ok := pub.(ed25519.PublicKey)
		if !ok || !ed25519.Verify(k, signed, sig) {
			return errors.New("bad signature")
		}
		return nil
	}
	if len(alg) != 5 {
		return fmt.Errorf("algorithm %s not allowed", alg)
	}
	h, newH := hasher(alg)
	if newH == nil {
		return fmt.Errorf("algorithm %s not allowed", alg)
	}
	d := newH()
	d.Write(signed)
	sum := d.Sum(nil)
	switch alg[:2] {
	case "RS":
		k, ok := pub.(*rsa.PublicKey)
		if !ok {
			return errors.New("key does not match algorithm")
		}
		return rsa.VerifyPKCS1v15(k, h, sum, sig)
	case "PS":
		k, ok := pub.(*rsa.PublicKey)
		if !ok {
			return errors.New("key does not match algorithm")
		}
		return rsa.VerifyPSS(k, h, sum, sig, nil)
	case "ES":
		k, ok := pub.(*ecdsa.PublicKey)
		if !ok || len(sig)%2 != 0 {
			return errors.New("key does not match algorithm")
		}
		r, s := new(big.Int).SetBytes(sig[:len(sig)/2]), new(big.Int).SetBytes(sig[len(sig)/2:])
		if !ecdsa.Verify(k, sum, r, s) {
			return errors.New("bad signature")
		}
		return nil
	}
	return fmt.Errorf("algorithm %s not allowed", alg)
}

// audience accepts "aud" as a string or a list.
type audience []string

func (a *audience) UnmarshalJSON(b []byte) error {
	var one string
	if json.Unmarshal(b, &one) == nil {
		*a = audience{one}
		return nil
	}
	var many []string
	err := json.Unmarshal(b, &many)
	*a = many
	return err
}

type claims struct {
	Iss string   `json:"iss"`
	Aud audience `json:"aud"`
	Exp *float64 `json:"exp"`
	Nbf *float64 `json:"nbf"`
}

// leeway forgives small clock differences between the issuer and this edge.
const leeway = 60 * time.Second

// VerifyJWT checks a compact JWT against the wall's settings. It returns why it failed.
func (c *JWKSCache) VerifyJWT(ctx context.Context, token string, cfg config.JWT, now time.Time) error {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return errors.New("not a JWT")
	}
	hb, err := b64(parts[0])
	if err != nil {
		return errors.New("bad header")
	}
	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(hb, &hdr); err != nil {
		return errors.New("bad header")
	}
	if hdr.Alg == "" || hdr.Alg == "none" || strings.HasPrefix(hdr.Alg, "HS") {
		return fmt.Errorf("algorithm %q not allowed", hdr.Alg)
	}
	if cfg.JWKSURL == "" {
		return errors.New("no JWKS URL set")
	}
	pub, err := c.key(ctx, cfg.JWKSURL, hdr.Kid)
	if err != nil {
		return err
	}
	sig, err := b64(parts[2])
	if err != nil {
		return errors.New("bad signature encoding")
	}
	if err := verify(hdr.Alg, pub, []byte(parts[0]+"."+parts[1]), sig); err != nil {
		return err
	}
	pb, err := b64(parts[1])
	if err != nil {
		return errors.New("bad payload")
	}
	var cl claims
	if err := json.Unmarshal(pb, &cl); err != nil {
		return errors.New("bad payload")
	}
	t := float64(now.Unix())
	if cl.Exp == nil || t > *cl.Exp+leeway.Seconds() {
		return errors.New("expired")
	}
	if cl.Nbf != nil && t+leeway.Seconds() < *cl.Nbf {
		return errors.New("not valid yet")
	}
	if cfg.Issuer != "" && cl.Iss != cfg.Issuer {
		return errors.New("wrong issuer")
	}
	if cfg.Audience != "" {
		ok := false
		for _, a := range cl.Aud {
			ok = ok || a == cfg.Audience
		}
		if !ok {
			return errors.New("wrong audience")
		}
	}
	return nil
}

// jwtFrom takes the token from the configured header (Authorization: Bearer … by default).
func jwtFrom(r *http.Request, header string) string {
	if header == "" {
		header = "Authorization"
	}
	v := strings.TrimSpace(r.Header.Get(header))
	if strings.EqualFold(header, "Authorization") {
		if len(v) > 7 && strings.EqualFold(v[:7], "Bearer ") {
			return strings.TrimSpace(v[7:])
		}
		return ""
	}
	return v
}
