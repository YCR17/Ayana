package webui

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func site() http.Handler {
	return serve(fstest.MapFS{
		"index.html":        {Data: []byte("<html>the dashboard</html>")},
		"assets/app-abc.js": {Data: []byte("console.log(1)")},
		"favicon.svg":       {Data: []byte("<svg/>")},
	})
}

func get(h http.Handler, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return rec
}

func TestFilesAreServedAsFiles(t *testing.T) {
	h := site()
	rec := get(h, http.MethodGet, "/assets/app-abc.js")
	if rec.Code != 200 || rec.Body.String() != "console.log(1)" {
		t.Fatalf("asset: %d %q", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("a hashed asset should be cached for good, got %q", cc)
	}
	if rec := get(h, http.MethodGet, "/favicon.svg"); rec.Code != 200 || !strings.HasPrefix(rec.Header().Get("Content-Type"), "image/svg+xml") {
		t.Errorf("favicon: %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
}

func TestEveryPageIsTheDashboard(t *testing.T) {
	h := site()
	// The pages are drawn by the router in the browser, so a deep link and a refresh both get index.html.
	for _, p := range []string{"/", "/sites", "/sites/api/requests", "/settings/general", "/topology"} {
		rec := get(h, http.MethodGet, p)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "the dashboard") {
			t.Errorf("%s: %d %q", p, rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
			t.Errorf("%s: the page must be checked again each time, got %q", p, cc)
		}
	}
}

func TestAMissingFileIsMissing(t *testing.T) {
	h := site()
	// A script that no longer exists (an old tab after an update) must not come back as HTML.
	for _, p := range []string{"/assets/old-123.js", "/robots.txt", "/missing.png"} {
		if rec := get(h, http.MethodGet, p); rec.Code != 404 {
			t.Errorf("%s: want 404, got %d", p, rec.Code)
		}
	}
}

func TestOnlyReadingIsAllowed(t *testing.T) {
	h := site()
	if rec := get(h, http.MethodPost, "/sites"); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST: %d", rec.Code)
	}
	if rec := get(h, http.MethodHead, "/sites"); rec.Code != 200 || rec.Body.Len() != 0 {
		t.Errorf("HEAD: %d with %d bytes", rec.Code, rec.Body.Len())
	}
}

func TestPathsCannotEscape(t *testing.T) {
	h := site()
	rec := get(h, http.MethodGet, "/assets/../../etc/passwd")
	if strings.Contains(rec.Body.String(), "root:") {
		t.Fatal("served a file from outside the dashboard")
	}
}

func TestWithoutADashboardTheAPIStillWorks(t *testing.T) {
	// A checkout that never ran `pnpm build`: dist/ has no index.html.
	h := serve(fstest.MapFS{".gitkeep": {Data: nil}})
	rec := get(h, http.MethodGet, "/")
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "pnpm build") {
		t.Errorf("want a note on how to build the dashboard, got %d %q", rec.Code, rec.Body.String())
	}
}
