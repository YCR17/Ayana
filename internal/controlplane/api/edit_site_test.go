package api

import (
	"strings"
	"testing"

	"ayana/pkg/config"
)

// A site's address can be changed: it keeps its id, the old address is free again, and the
// site added for it gets an id of its own.
func TestRenameSite(t *testing.T) {
	e := newEnv(t, "")
	add := func(host string) (int, string) {
		rec, d := e.do("POST", "/v1/domains", map[string]any{"host": host})
		id, _ := d["id"].(string)
		return rec.Code, id
	}
	if code, id := add("shop.example.com"); code != 201 || id != "shop-example-com" {
		t.Fatalf("create: %d %q", code, id)
	}
	rec, d := e.do("PUT", "/v1/domains/shop-example-com", map[string]any{"config": config.Domain{
		Host: "store.example.com", Aliases: []string{"www.store.example.com"}, Access: "tunnel",
		Cert: config.Cert{Mode: "none"}, Placeholder: config.Placeholder{Kind: "404"},
	}})
	if rec.Code != 200 || d["id"] != "shop-example-com" || d["host"] != "store.example.com" {
		t.Fatalf("rename: %d %s", rec.Code, rec.Body.String())
	}
	if got := hit(e.router, "www.store.example.com"); !strings.Contains(got, "Not found") {
		t.Fatalf("the new address: %q", got)
	}
	if got := hit(e.router, "shop.example.com"); !strings.Contains(got, "unknown_host") {
		t.Fatalf("the old address: %q", got)
	}
	if code, id := add("shop.example.com"); code != 201 || id != "shop-example-com-2" {
		t.Fatalf("the old address again: %d %q", code, id)
	}
	if code, _ := add("store.example.com"); code != 409 {
		t.Fatalf("an address in use: %d", code)
	}
}
