package router

import (
	"bytes"
	"compress/gzip"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"ayana/pkg/config"
)

/*
  The body rewrite step: find and replace in the answer a service sends back, like nginx's
  sub_filter. Rules are plain text or RE2 regexes (linear time: no pattern can hang the edge)
  and run in order.

  Only text answers are touched (HTML, CSS, JS, JSON, XML, SVG, plain text, or the step's own
  list), and only whole ones: the answer is held until it is complete, then rewritten, with
  Content-Length set again and ETag dropped. An answer bigger than the step's limit, a stream,
  a HEAD, a 204 or 304, or one in a compression the edge can't read (brotli) passes through
  unchanged. The edge asks the service for an uncompressed answer and can read gzip anyway.

  A redirect's Location and a cookie's Path can be moved too: /app/… becomes /home/app/….
*/

type bodyRule struct {
	re      *regexp.Regexp
	replace string
	literal bool // Replace is plain text, not a $1 template
}

// prepareBody compiles a body rewrite step once per swap.
func prepareBody(n *node) {
	c := n.cfg
	for _, r := range c.BodyRules {
		re, err := config.CompileBodyRule(r)
		if err != nil {
			continue // validation refuses these; never serve a half-compiled step
		}
		n.rules = append(n.rules, bodyRule{re: re, replace: r.Replace, literal: !r.Regex})
	}
	n.types = c.BodyTypes
	if len(n.types) == 0 {
		n.types = config.BodyTypesDefault
	}
	n.maxBody = c.BodyMaxKB << 10
	if n.maxBody <= 0 {
		n.maxBody = config.BodyMaxKBDefault << 10
	}
}

// bodyRewrite sends the request on and rewrites the answer on its way back.
func (rt *Router) bodyRewrite(x *exchange, n *node, retryable bool) bool {
	orig, origW := x.r, x.w
	defer func() { x.r, x.w = orig, origW }()
	r := orig.Clone(orig.Context())
	// An answer the edge can read and that is whole: no compression, no byte ranges.
	r.Header.Del("Accept-Encoding")
	r.Header.Del("Range")
	r.Header.Del("If-Range")
	// And always a full answer: a browser that kept a copy from before this step would get
	// "304 Not Modified" and go on using the old, unrewritten page.
	r.Header.Del("If-None-Match")
	r.Header.Del("If-Modified-Since")
	x.r = r
	bw := &bodyWriter{ResponseWriter: origW, n: n, head: orig.Method == http.MethodHead}
	x.w = bw
	failed := rt.next(x, n, retryable)
	x.rec.Rewrites += bw.finish()
	return failed
}

// bodyWriter holds a text answer until it is complete, then writes it rewritten. Anything it
// won't touch goes straight through.
type bodyWriter struct {
	http.ResponseWriter
	n      *node
	head   bool
	status int
	hold   bool // holding the body to rewrite it
	gz     bool // the held body is gzip
	buf    bytes.Buffer
	done   bool
}

func (b *bodyWriter) WriteHeader(code int) {
	if b.status != 0 {
		return
	}
	if code < 200 {
		b.ResponseWriter.WriteHeader(code) // 103 Early Hints and the like pass as they are
		return
	}
	b.status = code
	h := b.Header()
	b.moveHeaders(h)
	if b.touches(code, h) {
		b.hold = true
		b.gz = strings.EqualFold(h.Get("Content-Encoding"), "gzip")
		return // the header goes out with the rewritten body
	}
	b.ResponseWriter.WriteHeader(code)
}

// touches decides whether this answer is one to rewrite.
func (b *bodyWriter) touches(code int, h http.Header) bool {
	if b.head || code == http.StatusNoContent || code == http.StatusNotModified || code == http.StatusPartialContent || len(b.n.rules) == 0 {
		return false
	}
	switch strings.ToLower(h.Get("Content-Encoding")) {
	case "", "identity", "gzip":
	default:
		return false // brotli, zstd…: pass through rather than send garbage
	}
	if cl, err := strconv.Atoi(h.Get("Content-Length")); err == nil && cl > b.n.maxBody {
		return false
	}
	mt, _, err := mime.ParseMediaType(h.Get("Content-Type"))
	if err != nil {
		return false
	}
	for _, t := range b.n.types {
		if strings.EqualFold(mt, strings.TrimSpace(t)) {
			return true
		}
	}
	return false
}

func (b *bodyWriter) Write(p []byte) (int, error) {
	if b.status == 0 {
		b.WriteHeader(http.StatusOK)
	}
	if !b.hold {
		return b.ResponseWriter.Write(p)
	}
	if b.buf.Len()+len(p) > b.n.maxBody {
		// Bigger than the limit after all (no Content-Length up front): send what was held,
		// unchanged, and stream the rest.
		b.hold = false
		b.ResponseWriter.WriteHeader(b.status)
		if _, err := b.ResponseWriter.Write(b.buf.Bytes()); err != nil {
			return 0, err
		}
		b.buf.Reset()
		return b.ResponseWriter.Write(p)
	}
	return b.buf.Write(p)
}

// Flush streams only what passes through; a held answer goes out whole at the end.
func (b *bodyWriter) Flush() {
	if b.hold {
		return
	}
	if f, ok := b.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (b *bodyWriter) Unwrap() http.ResponseWriter { return b.ResponseWriter }

// finish writes a held answer, rewritten. It returns how many replacements were made.
func (b *bodyWriter) finish() int {
	if b.done || !b.hold {
		return 0
	}
	b.done = true
	body := b.buf.Bytes()
	h := b.Header()
	if b.gz {
		zr, err := gzip.NewReader(bytes.NewReader(body))
		var plain []byte
		if err == nil {
			plain, err = io.ReadAll(io.LimitReader(zr, int64(b.n.maxBody)+1))
		}
		if err != nil || len(plain) > b.n.maxBody {
			// Not readable after all, or too big unpacked: send it exactly as it came.
			b.ResponseWriter.WriteHeader(b.status)
			_, _ = b.ResponseWriter.Write(body)
			return 0
		}
		body = plain
		h.Del("Content-Encoding")
	}
	out, n := b.apply(body)
	h.Set("Content-Length", strconv.Itoa(len(out)))
	if n > 0 {
		// The service's checksums and dates describe the old body; without them the browser
		// asks again in full next time, and gets it rewritten.
		h.Del("ETag")
		h.Del("Last-Modified")
		h.Del("Content-MD5")
		h.Del("Digest")
	}
	b.ResponseWriter.WriteHeader(b.status)
	_, _ = b.ResponseWriter.Write(out)
	return n
}

// apply runs the rules in order and counts the replacements.
func (b *bodyWriter) apply(body []byte) ([]byte, int) {
	total := 0
	for _, r := range b.n.rules {
		n := len(r.re.FindAllIndex(body, -1))
		if n == 0 {
			continue
		}
		total += n
		if r.literal {
			body = r.re.ReplaceAllLiteral(body, []byte(r.replace))
		} else {
			body = r.re.ReplaceAll(body, []byte(r.replace))
		}
	}
	return body, total
}

// moveHeaders points a redirect and the service's cookies at the new place: a Location or a
// cookie Path starting with LocationFrom starts with LocationTo instead.
func (b *bodyWriter) moveHeaders(h http.Header) {
	from, to := b.n.cfg.LocationFrom, b.n.cfg.LocationTo
	if from == "" {
		return
	}
	if loc := h.Get("Location"); strings.HasPrefix(loc, from) {
		h.Set("Location", to+strings.TrimPrefix(loc, from))
	}
	cookies := h.Values("Set-Cookie")
	if len(cookies) == 0 {
		return
	}
	h.Del("Set-Cookie")
	for _, c := range cookies {
		parts := strings.Split(c, ";")
		for i, p := range parts {
			k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
			if ok && strings.EqualFold(k, "path") && strings.HasPrefix(v, from) {
				parts[i] = " Path=" + to + strings.TrimPrefix(v, from)
			}
		}
		h.Add("Set-Cookie", strings.Join(parts, ";"))
	}
}
