package router

import (
	"compress/gzip"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

/*
  Three small steps with one cable each:

  - cors: answers the browser's preflight itself and adds the CORS headers to what comes back,
    for the origins the step names (and no others).
  - body_limit: a request body bigger than the limit is turned away with 413.
  - compress: gzip for the text-like answers of a service that does not do it itself.
*/

/* ---------------- cors ---------------- */

type corsRules struct {
	any      bool // "*"
	exact    map[string]bool
	suffixes []string // "https://*.example.com" → scheme and ".example.com"
	methods  string
	headers  string // "" = what the browser asked for
	maxAge   string
	creds    bool
}

func prepareCORS(n *node) {
	c := n.cfg
	r := &corsRules{exact: map[string]bool{}, creds: c.CORSCredentials}
	for _, o := range c.CORSOrigins {
		o = strings.ToLower(strings.TrimRight(strings.TrimSpace(o), "/"))
		switch {
		case o == "*":
			r.any = true
		case strings.Contains(o, "://*."):
			i := strings.Index(o, "://*.")
			r.suffixes = append(r.suffixes, o[:i+3]+"\x00"+o[i+4:]) // "https://" and ".example.com"
		case o != "":
			r.exact[o] = true
		}
	}
	r.methods = strings.Join(c.CORSMethods, ", ")
	if r.methods == "" {
		r.methods = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
	}
	r.headers = strings.Join(c.CORSHeaders, ", ")
	age := c.CORSMaxAge
	if age <= 0 {
		age = 600
	}
	r.maxAge = strconv.Itoa(age)
	n.cors = r
}

// allows says whether an Origin header is one the step names.
func (r *corsRules) allows(origin string) bool {
	o := strings.ToLower(origin)
	if r.any || r.exact[o] {
		return true
	}
	for _, s := range r.suffixes {
		scheme, suffix, _ := strings.Cut(s, "\x00")
		if strings.HasPrefix(o, scheme) && strings.HasSuffix(o, suffix) && len(o) > len(scheme)+len(suffix) {
			host := o[len(scheme) : len(o)-len(suffix)]
			if !strings.ContainsAny(host, "/@:") { // only a name in front, never another address
				return true
			}
		}
	}
	return false
}

func (rt *Router) corsStep(x *exchange, n *node, retryable bool) bool {
	origin := x.r.Header.Get("Origin")
	if origin == "" || n.cors == nil || !n.cors.allows(origin) {
		return rt.next(x, n, retryable)
	}
	rules := n.cors
	// What a browser may read: the origin back (a "*" only when no cookies go along).
	allow := origin
	if rules.any && !rules.creds {
		allow = "*"
	}
	h := map[string]string{"Access-Control-Allow-Origin": allow}
	if rules.creds {
		h["Access-Control-Allow-Credentials"] = "true"
	}

	// The browser's question before the real request: answered here, the service never sees it.
	if x.r.Method == http.MethodOptions && x.r.Header.Get("Access-Control-Request-Method") != "" {
		w := x.w.Header()
		for k, v := range h {
			w.Set(k, v)
		}
		w.Set("Access-Control-Allow-Methods", rules.methods)
		if rules.headers != "" {
			w.Set("Access-Control-Allow-Headers", rules.headers)
		} else if ask := x.r.Header.Get("Access-Control-Request-Headers"); ask != "" {
			w.Set("Access-Control-Allow-Headers", ask)
		}
		w.Set("Access-Control-Max-Age", rules.maxAge)
		w.Add("Vary", "Origin")
		w.Add("Vary", "Access-Control-Request-Method")
		w.Add("Vary", "Access-Control-Request-Headers")
		x.rec.Upstream = "cors"
		x.w.WriteHeader(http.StatusNoContent)
		return false
	}

	orig := x.w
	defer func() { x.w = orig }()
	x.w = &editWriter{ResponseWriter: orig, set: h, vary: "Origin"}
	return rt.next(x, n, retryable)
}

/* ---------------- body limit ---------------- */

func (rt *Router) bodyLimit(x *exchange, n *node, retryable bool) bool {
	limit := int64(n.cfg.MaxBodyKB) * 1024
	if limit <= 0 {
		return rt.next(x, n, retryable)
	}
	if x.r.ContentLength > limit || x.body != nil && int64(len(x.body)) > limit {
		x.rec.Blocked = "body_limit"
		x.w.Header().Set("Connection", "close")
		writeJSON(x.w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body_too_large", "ray_id": x.rec.RayID})
		return false
	}
	// A body sent in pieces has no size up front: stop reading it at the limit.
	if x.body == nil && x.r.Body != nil && x.r.Body != http.NoBody {
		orig := x.r
		defer func() { x.r = orig }()
		r := orig.Clone(orig.Context())
		r.Body = http.MaxBytesReader(x.w, orig.Body, limit)
		x.r = r
	}
	return rt.next(x, n, retryable)
}

/* ---------------- compress ---------------- */

var gzipPool = sync.Pool{New: func() any { return gzip.NewWriter(nil) }}

const compressMin = 256 // bytes: smaller answers are not worth it

func compressible(ct string) bool {
	ct = strings.ToLower(ct)
	if strings.HasPrefix(ct, "text/event-stream") {
		return false
	}
	for _, p := range []string{"text/", "application/json", "application/javascript", "application/xml", "application/xhtml", "application/rss", "application/atom", "application/manifest+json", "image/svg+xml", "application/wasm"} {
		if strings.HasPrefix(ct, p) {
			return true
		}
	}
	return strings.Contains(ct, "+json") || strings.Contains(ct, "+xml")
}

type gzipWriter struct {
	http.ResponseWriter
	gz      *gzip.Writer
	decided bool
}

func (g *gzipWriter) WriteHeader(code int) {
	if g.decided {
		return
	}
	if code < 200 {
		g.ResponseWriter.WriteHeader(code) // 1xx: not the answer yet
		return
	}
	g.decided = true
	h := g.ResponseWriter.Header()
	size, _ := strconv.Atoi(h.Get("Content-Length"))
	sized := h.Get("Content-Length") != ""
	if code != http.StatusNoContent && code != http.StatusNotModified && code != http.StatusPartialContent &&
		h.Get("Content-Encoding") == "" && compressible(h.Get("Content-Type")) && (!sized || size >= compressMin) {
		h.Set("Content-Encoding", "gzip")
		h.Del("Content-Length")
		if et := h.Get("Etag"); et != "" && !strings.HasPrefix(et, "W/") {
			h.Set("Etag", "W/"+et) // the bytes differ now, the content does not
		}
		g.gz = gzipPool.Get().(*gzip.Writer)
		g.gz.Reset(g.ResponseWriter)
	}
	h.Add("Vary", "Accept-Encoding")
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipWriter) Write(p []byte) (int, error) {
	if !g.decided {
		g.WriteHeader(http.StatusOK)
	}
	if g.gz != nil {
		return g.gz.Write(p)
	}
	return g.ResponseWriter.Write(p)
}

func (g *gzipWriter) Flush() {
	if g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (g *gzipWriter) finish() {
	if g.gz != nil {
		_ = g.gz.Close()
		g.gz.Reset(nil)
		gzipPool.Put(g.gz)
		g.gz = nil
	}
}

func (rt *Router) compress(x *exchange, n *node, retryable bool) bool {
	r := x.r
	if r.Method == http.MethodHead || r.Header.Get("Upgrade") != "" || !acceptsGzip(r.Header.Get("Accept-Encoding")) {
		return rt.next(x, n, retryable)
	}
	orig := x.w
	g := &gzipWriter{ResponseWriter: orig}
	x.w = g
	defer func() { x.w = orig; g.finish() }()
	return rt.next(x, n, retryable)
}

func acceptsGzip(v string) bool {
	for _, part := range strings.Split(v, ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(name), "gzip") {
			continue
		}
		if _, q, ok := strings.Cut(strings.ReplaceAll(params, " ", ""), "q="); ok {
			f, err := strconv.ParseFloat(q, 64)
			return err != nil || f > 0
		}
		return true
	}
	return false
}
