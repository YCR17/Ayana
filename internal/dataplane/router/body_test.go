package router

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"ayana/pkg/config"
)

// service answers each path with a fixed body and headers, and remembers what it was sent.
type service struct {
	srv  *httptest.Server
	last http.Header
}

func newService(t *testing.T, answers map[string]func(w http.ResponseWriter)) *service {
	t.Helper()
	s := &service{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.UserAgent(), "ayana-health") {
			return
		}
		s.last = r.Header.Clone()
		if a, ok := answers[r.URL.Path]; ok {
			a(w)
			return
		}
		w.WriteHeader(404)
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func answer(ct, body string, extra ...string) func(w http.ResponseWriter) {
	return func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", ct)
		for i := 0; i+1 < len(extra); i += 2 {
			w.Header().Add(extra[i], extra[i+1])
		}
		io.WriteString(w, body)
	}
}

func bodyRoute(svcURL string, step config.Node) config.Domain {
	step.ID, step.Kind = "br", config.NodeBodyRewrite
	return appSite([]config.Node{step, up("s", svcURL)}, []config.Edge{e("1", "router", "br"), e("2", "br", "s")})
}

func TestBodyRewriteReplacesText(t *testing.T) {
	html := `<link href="/assets/app.css"><script src="/assets/app.js"></script><a href="http://internal:8080/x">x</a>`
	s := newService(t, map[string]func(http.ResponseWriter){
		"/":     answer("text/html; charset=utf-8", html, "ETag", `"v1"`),
		"/data": answer("application/json", `{"user":"user-42","next":"http://INTERNAL/y"}`),
		"/logo": answer("image/png", `"/assets/` /* bytes that happen to look like the rule */),
	})
	rt, hub := setup(t, bodyRoute(s.srv.URL, config.Node{BodyRules: []config.BodyRule{
		{Find: `"/assets/`, Replace: `"/home/assets/`},
		{Find: `http://internal(:\d+)?`, Replace: `https://public.example`, Regex: true, IgnoreCase: true},
		{Find: `user-(\d+)`, Replace: `u${1}`, Regex: true},
	}}))

	rec := get(rt, "app.example.com", "/", "Accept-Encoding", "gzip, br", "Range", "bytes=0-10")
	want := `<link href="/home/assets/app.css"><script src="/home/assets/app.js"></script><a href="https://public.example/x">x</a>`
	if rec.Code != 200 || rec.Body.String() != want {
		t.Fatalf("html: %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Content-Length") != strconv.Itoa(len(want)) || rec.Header().Get("ETag") != "" {
		t.Fatalf("Content-Length %q (want %d), ETag %q", rec.Header().Get("Content-Length"), len(want), rec.Header().Get("ETag"))
	}
	// The visitor's "br" is gone; Go's transport may ask for gzip on its own, and then unpacks
	// the answer itself. No byte range either: the edge needs the whole answer.
	if ae := s.last.Get("Accept-Encoding"); (ae != "" && ae != "gzip") || s.last.Get("Range") != "" {
		t.Fatalf("the service should be asked for a whole answer the edge can read: Accept-Encoding %q, Range %q", ae, s.last.Get("Range"))
	}
	if r := hub.Recent("app", 1); len(r) != 1 || r[0].Rewrites != 3 {
		t.Fatalf("the record should count 3 replacements: %+v", r)
	}

	rec = get(rt, "app.example.com", "/data")
	if rec.Body.String() != `{"user":"u42","next":"https://public.example/y"}` {
		t.Fatalf("json with a regex group and any case: %s", rec.Body.String())
	}
	rec = get(rt, "app.example.com", "/logo")
	if rec.Body.String() != `"/assets/` {
		t.Fatalf("an image must pass unchanged, got %q", rec.Body.String())
	}
	if r := httptest.NewRecorder(); true {
		req := httptest.NewRequest("HEAD", "http://app.example.com/", nil)
		rt.ServeHTTP(r, req)
		if r.Code != 200 || r.Body.Len() != 0 {
			t.Fatalf("HEAD: %d with %d bytes", r.Code, r.Body.Len())
		}
	}
}

// A browser that cached the page before the step existed asks "has it changed?". The service
// would say 304 and the browser would keep the old page with the old links: the edge asks for
// the full page instead, and the visitor gets it rewritten.
func TestBodyRewriteIgnoresTheBrowsersOldCopy(t *testing.T) {
	page := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", "Mon, 01 Jun 2026 00:00:00 GMT")
		if r.Header.Get("If-None-Match") == `"v1"` || r.Header.Get("If-Modified-Since") != "" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, `<script src="/assets/app.js"></script>`)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.UserAgent(), "ayana-health") {
			page(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	rt, _ := setup(t, bodyRoute(srv.URL, config.Node{BodyRules: []config.BodyRule{{Find: `"/assets/`, Replace: `"/home/assets/`}}}))
	rec := get(rt, "app.example.com", "/", "If-None-Match", `"v1"`, "If-Modified-Since", "Mon, 01 Jun 2026 00:00:00 GMT")
	if rec.Code != 200 || rec.Body.String() != `<script src="/home/assets/app.js"></script>` {
		t.Fatalf("a browser with an old copy should get the rewritten page, got %d %q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("ETag") != "" || rec.Header().Get("Last-Modified") != "" {
		t.Fatalf("a rewritten page carries no validators of the old one: ETag %q, Last-Modified %q", rec.Header().Get("ETag"), rec.Header().Get("Last-Modified"))
	}
}

func TestBodyRewriteRulesRunInOrder(t *testing.T) {
	s := newService(t, map[string]func(http.ResponseWriter){"/": answer("text/plain", "a")})
	rt, _ := setup(t, bodyRoute(s.srv.URL, config.Node{BodyRules: []config.BodyRule{{Find: "a", Replace: "b"}, {Find: "b", Replace: "c"}}}))
	if b := get(rt, "app.example.com", "/").Body.String(); b != "c" {
		t.Fatalf("a → b → c, got %q", b)
	}
	// A plain-text rule's replacement is plain text: $1 stays $1.
	rt, _ = setup(t, bodyRoute(s.srv.URL, config.Node{BodyRules: []config.BodyRule{{Find: "a", Replace: "$1 x"}}}))
	if b := get(rt, "app.example.com", "/").Body.String(); b != "$1 x" {
		t.Fatalf("plain replace, got %q", b)
	}
	// The dashboard's preview promises these too (previewBodyRules in model.ts).
	s2 := newService(t, map[string]func(http.ResponseWriter){"/": answer("text/plain", "v=2 a.b a+b")})
	rt, _ = setup(t, bodyRoute(s2.srv.URL, config.Node{BodyRules: []config.BodyRule{
		{Find: `v=(?P<n>\d)`, Replace: "version ${n}", Regex: true},
		{Find: "a.b", Replace: "X"}, // plain text: the dot is a dot
	}}))
	if b := get(rt, "app.example.com", "/").Body.String(); b != "version 2 X a+b" {
		t.Fatalf("named group and plain text with regex characters, got %q", b)
	}
}

func TestBodyRewriteLimitsAndEncodings(t *testing.T) {
	big := strings.Repeat("/assets/ ", 500) // 4.5 KB
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	io.WriteString(zw, `<img src="/assets/x.png">`)
	zw.Close()
	s := newService(t, map[string]func(http.ResponseWriter){
		"/big":     answer("text/plain", big),
		"/stream":  func(w http.ResponseWriter) { w.Header().Set("Content-Type", "text/plain"); w.(http.Flusher).Flush(); io.WriteString(w, big) },
		"/gzip":    answer("text/html", gz.String(), "Content-Encoding", "gzip"),
		"/brotli":  answer("text/html", "\x1b\x00opaque", "Content-Encoding", "br"),
		"/small":   answer("text/plain", "/assets/"),
		"/created": func(w http.ResponseWriter) { w.Header().Set("Content-Type", "text/plain"); w.WriteHeader(201); io.WriteString(w, "/assets/") },
	})
	rt, _ := setup(t, bodyRoute(s.srv.URL, config.Node{BodyMaxKB: 1, BodyRules: []config.BodyRule{{Find: "/assets/", Replace: "/home/assets/"}}}))

	if b := get(rt, "app.example.com", "/big").Body.String(); b != big {
		t.Fatal("an answer over the limit (with Content-Length) must pass unchanged and whole")
	}
	if b := get(rt, "app.example.com", "/stream").Body.String(); b != big {
		t.Fatalf("an answer over the limit (streamed, no length) must pass unchanged and whole, got %d bytes", len(b))
	}
	rec := get(rt, "app.example.com", "/gzip")
	if rec.Body.String() != `<img src="/home/assets/x.png">` || rec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("gzip is read, rewritten and sent plain: %q, encoding %q", rec.Body.String(), rec.Header().Get("Content-Encoding"))
	}
	rec = get(rt, "app.example.com", "/brotli")
	if rec.Body.String() != "\x1b\x00opaque" || rec.Header().Get("Content-Encoding") != "br" {
		t.Fatal("brotli can't be read: it must pass exactly as it came")
	}
	if b := get(rt, "app.example.com", "/small").Body.String(); b != "/home/assets/" {
		t.Fatalf("small: %q", b)
	}
	if rec := get(rt, "app.example.com", "/created"); rec.Code != 201 || rec.Body.String() != "/home/assets/" {
		t.Fatalf("the status is kept: %d %q", rec.Code, rec.Body.String())
	}
}

func TestBodyRewriteMovesRedirectsAndCookies(t *testing.T) {
	s := newService(t, map[string]func(http.ResponseWriter){
		"/login": func(w http.ResponseWriter) {
			w.Header().Add("Set-Cookie", "sid=1; Path=/app; HttpOnly")
			w.Header().Add("Set-Cookie", "theme=dark; Path=/other")
			w.Header().Set("Location", "/app/dashboard")
			w.WriteHeader(302)
		},
	})
	rt, _ := setup(t, bodyRoute(s.srv.URL, config.Node{LocationFrom: "/app", LocationTo: "/home/app"}))
	rec := get(rt, "app.example.com", "/login")
	if rec.Code != 302 || rec.Header().Get("Location") != "/home/app/dashboard" {
		t.Fatalf("redirect: %d to %q", rec.Code, rec.Header().Get("Location"))
	}
	cookies := strings.Join(rec.Header().Values("Set-Cookie"), " | ")
	if !strings.Contains(cookies, "Path=/home/app") || !strings.Contains(cookies, "Path=/other") || !strings.Contains(cookies, "HttpOnly") {
		t.Fatalf("cookies: %s", cookies)
	}
}

func TestBodyRewriteWithFailoverAndFixedAnswer(t *testing.T) {
	bad := backend(t, "bad", 502, nil)
	good := newService(t, map[string]func(http.ResponseWriter){"/": answer("text/html", "<p>/assets/</p>")})
	d := appSite(
		[]config.Node{{ID: "br", Kind: config.NodeBodyRewrite, BodyRules: []config.BodyRule{{Find: "/assets/", Replace: "/static/"}}}, {ID: "f", Kind: config.NodeFailover}, up("a", bad.URL), up("b", good.srv.URL)},
		[]config.Edge{e("1", "router", "br"), e("2", "br", "f"), e("3", "f", "a"), e("4", "f", "b")},
	)
	rt, _ := setup(t, d)
	if rec := get(rt, "app.example.com", "/"); rec.Code != 200 || rec.Body.String() != "<p>/static/</p>" {
		t.Fatalf("the backup's answer, rewritten once: %d %q", rec.Code, rec.Body.String())
	}
	mock := appSite(
		[]config.Node{{ID: "br", Kind: config.NodeBodyRewrite, BodyRules: []config.BodyRule{{Find: "old", Replace: "new"}}}, {ID: "m", Kind: config.NodeMock, MockStatus: 200, MockBody: `{"v":"old"}`}},
		[]config.Edge{e("1", "router", "br"), e("2", "br", "m")},
	)
	rt, _ = setup(t, mock)
	if rec := get(rt, "app.example.com", "/"); rec.Body.String() != `{"v":"new"}` {
		t.Fatalf("a fixed answer is rewritten too: %q", rec.Body.String())
	}
}
