package auth

import (
	"net/http/httptest"
	"testing"

	"ayana/pkg/config"
)

func TestBasic(t *testing.T) {
	h, _ := HashPassword("correct horse")
	a := config.Auth{Enabled: true, Kind: "basic", Realm: "Staging", Users: []config.BasicUser{{Name: "qa", Hash: h}}, SkipPaths: []string{"/health", "/.well-known/*"}}

	r := httptest.NewRequest("GET", "/", nil)
	if res := Check(r, a); res.OK || res.Status != 401 || res.Challenge == "" {
		t.Fatalf("no credentials should be challenged: %+v", res)
	}
	r.SetBasicAuth("qa", "correct horse")
	if !Check(r, a).OK {
		t.Fatal("right password should pass")
	}
	r.SetBasicAuth("qa", "wrong")
	if Check(r, a).OK {
		t.Fatal("wrong password should fail")
	}
	if !Check(httptest.NewRequest("GET", "/.well-known/acme", nil), a).OK {
		t.Fatal("open path should skip the wall")
	}
}

func TestAPIKey(t *testing.T) {
	a := config.Auth{Enabled: true, Kind: "api_key", APIHeader: "X-API-Key", APIKeys: []config.APIKey{{ID: "k1", Hash: HashKey("ayk_secret")}}}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("X-API-Key", "ayk_secret")
	if !Check(r, a).OK {
		t.Fatal("valid key should pass")
	}
	r.Header.Set("X-API-Key", "ayk_other")
	if Check(r, a).OK {
		t.Fatal("unknown key should fail")
	}
}

func TestJWTFailsClosed(t *testing.T) {
	a := config.Auth{Enabled: true, Kind: "jwt"}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Authorization", "Bearer x.y.z")
	if Check(r, a).OK {
		t.Fatal("unverified JWT must not pass")
	}
}
