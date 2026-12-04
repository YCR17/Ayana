package auth

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"

	"ayana/pkg/config"
)

// Result says whether a request may pass the login wall, and if not, how to answer.
type Result struct {
	OK        bool
	Status    int
	Challenge string // WWW-Authenticate value
	Reason    string
}

var pass = Result{OK: true}

// Check applies the domain's login wall to r.
func Check(r *http.Request, a config.Auth) Result {
	if !a.Enabled {
		return pass
	}
	for _, p := range a.SkipPaths {
		if p == r.URL.Path || strings.HasSuffix(p, "*") && strings.HasPrefix(r.URL.Path, strings.TrimSuffix(p, "*")) {
			return pass
		}
	}
	switch a.Kind {
	case "basic":
		user, pw, ok := r.BasicAuth()
		if ok {
			for _, u := range a.Users {
				if subtle.ConstantTimeCompare([]byte(u.Name), []byte(user)) == 1 && bcrypt.CompareHashAndPassword([]byte(u.Hash), []byte(pw)) == nil {
					return pass
				}
			}
		}
		return Result{Status: http.StatusUnauthorized, Challenge: `Basic realm="` + strings.ReplaceAll(a.Realm, `"`, "") + `", charset="UTF-8"`, Reason: "password"}
	case "api_key":
		key := r.Header.Get(a.APIHeader)
		if key != "" {
			sum := sha256.Sum256([]byte(key))
			got := hex.EncodeToString(sum[:])
			for _, k := range a.APIKeys {
				if k.Hash != "" && subtle.ConstantTimeCompare([]byte(k.Hash), []byte(got)) == 1 {
					return pass
				}
			}
		}
		return Result{Status: http.StatusUnauthorized, Reason: "api_key"}
	case "jwt":
		// Verified against the issuer's published keys (jwt.go); anything wrong stays out.
		tok := jwtFrom(r, a.JWT.Header)
		if tok == "" {
			return Result{Status: http.StatusUnauthorized, Challenge: `Bearer realm="` + strings.ReplaceAll(a.Realm, `"`, "") + `"`, Reason: "jwt_missing"}
		}
		if err := DefaultJWKS.VerifyJWT(r.Context(), tok, a.JWT, time.Now()); err != nil {
			return Result{Status: http.StatusUnauthorized, Challenge: `Bearer error="invalid_token"`, Reason: "jwt: " + err.Error()}
		}
		return pass
	}
	return Result{Status: http.StatusUnauthorized, Reason: "unknown_kind"}
}

// HashKey is how API keys are stored: never the key itself.
func HashKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// HashPassword is how basic-auth passwords are stored.
func HashPassword(pw string) (string, error) {
	b, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.DefaultCost)
	return string(b), err
}
