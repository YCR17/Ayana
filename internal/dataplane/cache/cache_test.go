package cache

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func entry(body string) *Entry {
	return &Entry{Status: 200, Header: http.Header{"Content-Type": {"text/plain"}}, Body: []byte(body)}
}

func TestExpiryAndLRU(t *testing.T) {
	s := New(2000)
	now := time.Unix(1000, 0)
	s.now = func() time.Time { return now }

	s.Put("a", "k1", "/one", entry("one"), time.Minute)
	if _, ok := s.Get("k1"); !ok {
		t.Fatal("fresh entry must be found")
	}
	now = now.Add(2 * time.Minute)
	if _, ok := s.Get("k1"); ok {
		t.Fatal("expired entry must be gone")
	}

	// Three ~600 byte answers fit a 2000 byte budget; the fourth pushes out the oldest unused.
	big := string(make([]byte, 300))
	for _, k := range []string{"x1", "x2", "x3"} {
		s.Put("a", k, "/"+k, entry(big), time.Hour)
	}
	s.Get("x1") // x1 is now the most recently used; x2 is the oldest
	s.Put("a", "x4", "/x4", entry(big), time.Hour)
	if _, ok := s.Get("x2"); ok {
		t.Fatal("the least recently used answer must go first")
	}
	if _, ok := s.Get("x1"); !ok {
		t.Fatal("a recently used answer must stay")
	}
	if s.used > s.max {
		t.Fatalf("over budget: %d > %d", s.used, s.max)
	}
}

func TestPurgeByPrefixAndSite(t *testing.T) {
	s := New(1 << 20)
	s.Put("shop", "1", "/api/products?id=1", entry("a"), time.Hour)
	s.Put("shop", "2", "/api/cart", entry("b"), time.Hour)
	s.Put("shop", "3", "/assets/app.js", entry("c"), time.Hour)
	s.Put("blog", "4", "/api/posts", entry("d"), time.Hour)
	if n := s.Purge("shop", "/api/"); n != 2 {
		t.Fatalf("purged %d, want 2", n)
	}
	if st := s.SiteStats("blog"); st.Entries != 1 {
		t.Fatal("purging one site must not touch another")
	}
	if n := s.Purge("shop", ""); n != 1 {
		t.Fatalf("an empty prefix purges the rest: %d", n)
	}
}

func TestJoinFinish(t *testing.T) {
	s := New(1 << 20)
	lead, _ := s.Join("k")
	if !lead {
		t.Fatal("the first caller leads")
	}
	lead2, wait := s.Join("k")
	if lead2 || wait == nil {
		t.Fatal("the second caller waits")
	}
	got := make(chan *Entry)
	go func() { got <- wait(make(chan struct{})) }()
	e := entry("shared")
	s.Finish("k", e)
	if (<-got) != e {
		t.Fatal("a waiter gets the leader's answer")
	}
	if lead3, _ := s.Join("k"); !lead3 {
		t.Fatal("after Finish the next caller leads again")
	}
}

func TestEligibleAndStorable(t *testing.T) {
	get := httptest.NewRequest("GET", "/api/products", nil)
	if !Eligible(get, nil) || Eligible(get, []string{"/assets"}) || !Eligible(get, []string{"/api"}) {
		t.Fatal("path prefixes")
	}
	post := httptest.NewRequest("POST", "/api/products", nil)
	withCookie := httptest.NewRequest("GET", "/api/products", nil)
	withCookie.Header.Set("Cookie", "session=1")
	if Eligible(post, nil) || Eligible(withCookie, nil) {
		t.Fatal("POST and personal requests are never cached")
	}
	cases := []struct {
		status int
		h      http.Header
		ok     bool
	}{
		{200, http.Header{}, true},
		{404, http.Header{}, true},
		{500, http.Header{}, false},
		{200, http.Header{"Set-Cookie": {"a=1"}}, false},
		{200, http.Header{"Cache-Control": {"no-store"}}, false},
		{200, http.Header{"Cache-Control": {"private, max-age=60"}}, false},
		{200, http.Header{"Vary": {"Accept-Encoding"}}, true},
		{200, http.Header{"Vary": {"Accept-Language"}}, false},
	}
	for _, c := range cases {
		if Storable(c.status, c.h) != c.ok {
			t.Errorf("Storable(%d, %v) != %v", c.status, c.h, c.ok)
		}
	}
}
