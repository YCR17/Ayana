package auth

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ayana/pkg/config"
)

func enc(v any) string {
	b, _ := json.Marshal(v)
	return base64.RawURLEncoding.EncodeToString(b)
}

func signRS(t *testing.T, k *rsa.PrivateKey, kid string, claims map[string]any) string {
	head := enc(map[string]string{"alg": "RS256", "kid": kid, "typ": "JWT"}) + "." + enc(claims)
	sum := sha256.Sum256([]byte(head))
	sig, err := rsa.SignPKCS1v15(rand.Reader, k, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return head + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func signES(t *testing.T, k *ecdsa.PrivateKey, kid string, claims map[string]any) string {
	head := enc(map[string]string{"alg": "ES256", "kid": kid}) + "." + enc(claims)
	sum := sha256.Sum256([]byte(head))
	r, s, err := ecdsa.Sign(rand.Reader, k, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return head + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func rsaJWK(kid string, k *rsa.PublicKey) map[string]string {
	return map[string]string{"kty": "RSA", "kid": kid, "use": "sig", "n": base64.RawURLEncoding.EncodeToString(k.N.Bytes()), "e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(k.E)).Bytes())}
}

func TestJWTLoginWall(t *testing.T) {
	rk, _ := rsa.GenerateKey(rand.Reader, 2048)
	ek, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	rotated, _ := rsa.GenerateKey(rand.Reader, 2048)
	var withRotated atomic.Bool
	var fetches atomic.Int32
	issuer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetches.Add(1)
		keys := []map[string]string{
			rsaJWK("r1", &rk.PublicKey),
			{"kty": "EC", "kid": "e1", "crv": "P-256", "x": base64.RawURLEncoding.EncodeToString(ek.X.FillBytes(make([]byte, 32))), "y": base64.RawURLEncoding.EncodeToString(ek.Y.FillBytes(make([]byte, 32)))},
		}
		if withRotated.Load() {
			keys = append(keys, rsaJWK("r2", &rotated.PublicKey))
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": keys})
	}))
	defer issuer.Close()

	wall := config.Auth{Enabled: true, Kind: "jwt", Realm: "api", JWT: config.JWT{JWKSURL: issuer.URL, Issuer: "https://id.example.com", Audience: "shop"}}
	now := time.Now().Unix()
	good := map[string]any{"iss": "https://id.example.com", "aud": "shop", "exp": now + 300, "sub": "u1"}
	with := func(tok string) *http.Request {
		r := httptest.NewRequest("GET", "http://shop.example.com/api", nil)
		if tok != "" {
			r.Header.Set("Authorization", "Bearer "+tok)
		}
		return r
	}

	if res := Check(with(signRS(t, rk, "r1", good)), wall); !res.OK {
		t.Fatalf("valid RS256: %+v", res)
	}
	if res := Check(with(signES(t, ek, "e1", good)), wall); !res.OK {
		t.Fatalf("valid ES256: %+v", res)
	}

	bad := map[string]map[string]any{
		"expired":        {"iss": "https://id.example.com", "aud": "shop", "exp": now - 3600},
		"wrong audience": {"iss": "https://id.example.com", "aud": []string{"admin"}, "exp": now + 300},
		"wrong issuer":   {"iss": "https://evil.example", "aud": "shop", "exp": now + 300},
		"no expiry":      {"iss": "https://id.example.com", "aud": "shop"},
	}
	for why, c := range bad {
		if res := Check(with(signRS(t, rk, "r1", c)), wall); res.OK || !strings.Contains(res.Reason, "jwt") {
			t.Errorf("%s must be refused: %+v", why, res)
		}
	}
	if res := Check(with(""), wall); res.OK || res.Reason != "jwt_missing" {
		t.Fatalf("no token: %+v", res)
	}

	// A token signed by someone else, "none" and HMAC are refused.
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	if res := Check(with(signRS(t, other, "r1", good)), wall); res.OK {
		t.Fatal("foreign signature accepted")
	}
	none := enc(map[string]string{"alg": "none"}) + "." + enc(good) + "."
	hs := enc(map[string]string{"alg": "HS256"}) + "." + enc(good) + ".c2ln"
	for _, tok := range []string{none, hs} {
		if res := Check(with(tok), wall); res.OK {
			t.Fatalf("%s accepted", tok[:20])
		}
	}

	// The issuer rotates keys: an unknown kid refreshes the set once.
	withRotated.Store(true)
	DefaultJWKS.mu.Lock()
	DefaultJWKS.sets[issuer.URL].fetched = time.Now().Add(-time.Minute) // past the 30 s guard
	DefaultJWKS.mu.Unlock()
	before := fetches.Load()
	if res := Check(with(signRS(t, rotated, "r2", good)), wall); !res.OK {
		t.Fatalf("rotated key: %+v", res)
	}
	if fetches.Load() != before+1 {
		t.Fatalf("want one refetch, got %d", fetches.Load()-before)
	}
}
