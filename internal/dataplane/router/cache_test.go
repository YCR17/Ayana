package router

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ayana/internal/dataplane/auth"
	"ayana/pkg/config"
)

// origin counts its calls and answers slowly enough for requests to overlap.
func origin(t *testing.T, delay time.Duration, header map[string]string) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	var calls atomic.Int64
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return // the pool's health checks are not visitors
		}
		calls.Add(1)
		time.Sleep(delay)
		for k, v := range header {
			w.Header().Set(k, v)
		}
		io.WriteString(w, "products v1")
	}))
	t.Cleanup(s.Close)
	return s, &calls
}

func cachedSite(url string) config.Domain {
	d := config.Domain{ID: "shop", Host: "shop.example.com", Routes: config.RouteGraph{
		Nodes: []config.Node{{ID: "router", Kind: config.NodeRouter}, {ID: "u", Kind: config.NodeUpstream, Address: url}},
		Edges: []config.Edge{{ID: "e", From: "router", To: "u"}},
	}}
	d.Defaults()
	d.Pipeline.Cache.Enabled = true
	return d
}

func fetch(rt http.Handler, path string, hdr ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "http://shop.example.com"+path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		r.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, r)
	return rec
}

func TestCacheHit(t *testing.T) {
	o, calls := origin(t, 0, nil)
	rt, hub := setup(t, cachedSite(o.URL))

	first := fetch(rt, "/api/products?page=1")
	second := fetch(rt, "/api/products?page=1")
	if first.Header().Get("Ayana-Cache") != "MISS" || second.Header().Get("Ayana-Cache") != "HIT" {
		t.Fatalf("want MISS then HIT, got %q then %q", first.Header().Get("Ayana-Cache"), second.Header().Get("Ayana-Cache"))
	}
	if second.Body.String() != "products v1" || second.Code != 200 || calls.Load() != 1 {
		t.Fatalf("the hit must replay the answer without a call: %d %q calls=%d", second.Code, second.Body.String(), calls.Load())
	}
	if fetch(rt, "/api/products?page=2").Header().Get("Ayana-Cache") != "MISS" {
		t.Fatal("a different query is a different answer")
	}
	if r := hub.Recent("shop", 1)[0]; r.Cache != "MISS" {
		t.Fatalf("telemetry: %+v", r)
	}
	if st := rt.Cache("shop"); st.Hits != 1 || st.Misses != 2 || st.Entries != 2 {
		t.Fatalf("stats: %+v", st)
	}
}

func TestCacheBypass(t *testing.T) {
	o, calls := origin(t, 0, map[string]string{"Cache-Control": "no-store"})
	rt, _ := setup(t, cachedSite(o.URL))
	fetch(rt, "/api/products")
	if fetch(rt, "/api/products").Header().Get("Ayana-Cache") != "MISS" || calls.Load() != 2 {
		t.Fatal("no-store answers must never be reused")
	}

	o2, calls2 := origin(t, 0, nil)
	rt2, _ := setup(t, cachedSite(o2.URL))
	fetch(rt2, "/api/me", "Authorization", "Bearer x")
	fetch(rt2, "/api/me", "Authorization", "Bearer y")
	fetch(rt2, "/api/me", "Cookie", "session=1")
	if calls2.Load() != 3 {
		t.Fatalf("personal requests are never answered from the cache: %d calls", calls2.Load())
	}
	if h := fetch(rt2, "/api/me", "Cookie", "session=1").Header().Get("Ayana-Cache"); h != "" {
		t.Fatalf("a bypassed request has no cache header, got %q", h)
	}
}

func TestCacheCoalescing(t *testing.T) {
	o, calls := origin(t, 150*time.Millisecond, nil)
	rt, _ := setup(t, cachedSite(o.URL))

	const n = 12
	var wg sync.WaitGroup
	got := make([]string, n)
	for i := range n {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			rec := fetch(rt, "/api/flash-sale")
			if rec.Body.String() != "products v1" {
				got[i] = "bad body"
				return
			}
			got[i] = rec.Header().Get("Ayana-Cache")
		}(i)
	}
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("%d identical requests must cost one call, got %d", n, calls.Load())
	}
	count := map[string]int{}
	for _, g := range got {
		count[g]++
	}
	if count["MISS"] != 1 || count["COALESCED"]+count["HIT"] != n-1 {
		t.Fatalf("answers: %v", count)
	}
	if st := rt.Cache("shop"); st.Coalesced < 1 {
		t.Fatalf("stats: %+v", st)
	}
}

func TestCachePurgeAndSwitchOff(t *testing.T) {
	o, calls := origin(t, 0, nil)
	d := cachedSite(o.URL)
	rt, _ := setup(t, d)
	fetch(rt, "/api/products")
	fetch(rt, "/assets/app.js")
	if n := rt.PurgeCache("shop", "/api"); n != 1 {
		t.Fatalf("purged %d", n)
	}
	if fetch(rt, "/api/products").Header().Get("Ayana-Cache") != "MISS" || fetch(rt, "/assets/app.js").Header().Get("Ayana-Cache") != "HIT" {
		t.Fatal("purge must drop only the prefix")
	}
	if calls.Load() != 3 {
		t.Fatalf("calls %d", calls.Load())
	}

	d.Pipeline.Cache.Enabled = false
	rt.Swap([]config.Domain{d}, nil)
	if st := rt.Cache("shop"); st.Entries != 0 {
		t.Fatalf("switching the cache off frees its answers: %+v", st)
	}
	if h := fetch(rt, "/assets/app.js").Header().Get("Ayana-Cache"); h != "" {
		t.Fatalf("cache off: %q", h)
	}
}

func TestCacheSkipsLoginWalls(t *testing.T) {
	o, calls := origin(t, 0, nil)
	d := cachedSite(o.URL)
	d.Pipeline.Auth = config.Auth{Enabled: true, Kind: "api_key", APIHeader: "X-API-Key", APIKeys: []config.APIKey{{ID: "k", Hash: auth.HashKey("secret")}}}
	rt, _ := setup(t, d)
	fetch(rt, "/api/products", "X-API-Key", "secret")
	fetch(rt, "/api/products", "X-API-Key", "secret")
	if calls.Load() != 2 {
		t.Fatalf("a site behind a login wall is never cached: %d calls", calls.Load())
	}
}
