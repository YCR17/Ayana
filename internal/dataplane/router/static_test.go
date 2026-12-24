package router

import (
	"net/http"
	"strings"
	"testing"

	"ayana/internal/files"
	"ayana/pkg/config"
)

func TestStaticFiles(t *testing.T) {
	store, err := files.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	for name, body := range map[string]string{
		"web/index.html": "home", "web/docs/index.html": "docs", "web/assets/app-3f9a1c2b.js": "js",
		"web/.env": "secret", "web/404.html": "lost", "other/x.txt": "other",
	} {
		if err := store.Write(name, strings.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	serve := func(spa bool) *Router {
		rt, _ := setup(t, graph([]config.Node{{ID: "f", Kind: config.NodeStatic, Folder: "web", SPA: spa}}, edge("e1", "router", "f")))
		rt.SetFiles(store)
		return rt
	}
	rt := serve(false)
	for path, want := range map[string]struct {
		code int
		body string
	}{
		"/":                       {200, "home"},
		"/docs/":                  {200, "docs"},
		"/assets/app-3f9a1c2b.js": {200, "js"},
		"/nothing":                {404, "lost"},
		"/.env":                   {404, "lost"},
		"/../other/x.txt":         {404, "lost"},
		"/%2e%2e/other/x.txt":     {404, "lost"},
		`/..%5cother%5cx.txt`:     {404, "lost"},
	} {
		rec := from(rt, "192.0.2.1", path)
		if rec.Code != want.code || rec.Body.String() != want.body {
			t.Errorf("%s: %d %q, want %d %q", path, rec.Code, rec.Body, want.code, want.body)
		}
	}
	if rec := from(rt, "192.0.2.1", "/docs"); rec.Code != http.StatusMovedPermanently || rec.Header().Get("Location") != "./docs/" {
		t.Errorf("a folder without its slash: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	if cc := from(rt, "192.0.2.1", "/assets/app-3f9a1c2b.js").Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Errorf("a hashed file is kept: %q", cc)
	}
	if cc := from(rt, "192.0.2.1", "/").Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("a page is asked for again: %q", cc)
	}
	app := serve(true)
	if rec := from(app, "192.0.2.1", "/settings/profile"); rec.Code != 200 || rec.Body.String() != "home" {
		t.Errorf("a single-page app answers its own addresses: %d %q", rec.Code, rec.Body)
	}
	if rec := from(app, "192.0.2.1", "/missing.js"); rec.Code != 404 {
		t.Errorf("a missing file is still missing: %d", rec.Code)
	}
}
