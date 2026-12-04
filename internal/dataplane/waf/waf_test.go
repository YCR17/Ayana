package waf

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"ayana/pkg/config"
)

const attack = "1%27%20OR%20%271%27%3D%271" // 1' OR '1'='1

func get(url string) *http.Request {
	r := httptest.NewRequest("GET", url, nil)
	r.Header.Set("User-Agent", "Mozilla/5.0")
	r.Header.Set("Accept", "text/html")
	return r
}

func sqli() *http.Request { return get("http://shop.example.com/products?id=" + attack) }

var prevention = config.WAF{Enabled: true, Mode: "prevention", Paranoia: 1, AnomalyThreshold: 5}

func TestPreventionBlocksSQLi(t *testing.T) {
	w, err := NewEngine().For(prevention)
	if err != nil {
		t.Fatal(err)
	}
	res, err := Inspect(w, sqli(), "203.0.113.9", "ray1")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Blocked || res.Status != 403 || len(res.Matches) == 0 {
		t.Fatalf("want blocked 403 with matches, got %+v", res)
	}
	var sql *Match
	for i := range res.Matches {
		if res.Matches[i].Category == "SQLi" {
			sql = &res.Matches[i]
			break
		}
	}
	if sql == nil || sql.Variable == "" || sql.Payload == "" || sql.End <= sql.Start {
		t.Fatalf("want an SQLi match with its payload: %+v", res.Matches)
	}
}

func TestDetectionOnlyLogs(t *testing.T) {
	d := prevention
	d.Mode = "detection"
	w, _ := NewEngine().For(d)
	res, err := Inspect(w, sqli(), "203.0.113.9", "ray2")
	if err != nil {
		t.Fatal(err)
	}
	if res.Blocked || len(res.Matches) == 0 {
		t.Fatalf("detection must log but not block: %+v", res)
	}
}

func TestCleanRequestPasses(t *testing.T) {
	w, _ := NewEngine().For(prevention)
	res, _ := Inspect(w, get("http://shop.example.com/products?id=42&sort=price"), "203.0.113.9", "ray3")
	if res.Blocked || len(res.Matches) > 0 {
		t.Fatalf("a normal request must pass clean: %+v", res)
	}
}

func TestBodyIsInspectedAndKept(t *testing.T) {
	w, _ := NewEngine().For(prevention)
	r := httptest.NewRequest("POST", "http://shop.example.com/login", stringsReader("user=admin&pass=x"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("User-Agent", "Mozilla/5.0")
	r.Header.Set("Accept", "text/html")
	if res, _ := Inspect(w, r, "203.0.113.9", "ray4"); res.Blocked {
		t.Fatalf("a normal form must pass: %+v", res)
	}
	b := make([]byte, 64)
	n, _ := r.Body.Read(b)
	if string(b[:n]) != "user=admin&pass=x" {
		t.Fatalf("the body must still be readable after inspection, got %q", b[:n])
	}

	bad := httptest.NewRequest("POST", "http://shop.example.com/comment", stringsReader("text=<script>alert(document.cookie)</script>"))
	bad.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	bad.Header.Set("User-Agent", "Mozilla/5.0")
	bad.Header.Set("Accept", "text/html")
	if res, _ := Inspect(w, bad, "203.0.113.9", "ray5"); !res.Blocked {
		t.Fatalf("XSS in the body must be blocked: %+v", res)
	}
}

func TestExclusionAllowsOneEndpoint(t *testing.T) {
	e := NewEngine()
	blocked, _ := e.For(prevention)
	first, _ := Inspect(blocked, sqli(), "203.0.113.9", "a")
	allow := prevention
	for _, m := range first.Matches {
		allow.Exclusions = append(allow.Exclusions, config.WAFExclusion{RuleID: strconv.Itoa(m.RuleID), Path: "/products"})
	}
	allowed, err := e.For(allow)
	if err != nil {
		t.Fatal(err)
	}
	if res, _ := Inspect(allowed, sqli(), "203.0.113.9", "b"); res.Blocked {
		t.Fatalf("excluded rules must not block /products: %+v", res)
	}
	// Elsewhere the same payload is still stopped.
	if res, _ := Inspect(allowed, get("http://shop.example.com/search?q="+attack), "203.0.113.9", "c"); !res.Blocked {
		t.Fatalf("the exclusion must only cover its own path: %+v", res)
	}
}

func TestCacheSharesEqualSettings(t *testing.T) {
	e := NewEngine()
	b := prevention
	b.Enabled = false // not part of the compiled rules
	w1, _ := e.For(prevention)
	w2, _ := e.For(b)
	if w1 != w2 || e.Size() != 1 {
		t.Fatalf("equal settings must share one WAF (size %d)", e.Size())
	}
	c := prevention
	c.Paranoia = 2
	if _, err := e.For(c); err != nil || e.Size() != 2 {
		t.Fatalf("a new setting builds a new WAF: %v, size %d", err, e.Size())
	}
	e.Keep(map[string]bool{Key(c): true})
	if e.Size() != 1 {
		t.Fatalf("Keep must drop unused settings, size %d", e.Size())
	}
}

func TestBadExclusionRefused(t *testing.T) {
	if _, err := Directives(config.WAF{Exclusions: []config.WAFExclusion{{RuleID: "942100", Path: `/x" ; Include /etc`}}}); err == nil {
		t.Fatal("a path that could inject directives must be refused")
	}
	if _, err := Directives(config.WAF{Exclusions: []config.WAFExclusion{{RuleID: "abc", Path: "/x"}}}); err == nil {
		t.Fatal("a non-numeric rule id must be refused")
	}
}
