package router

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"hash/fnv"
	"io"
	mrand "math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ayana/internal/dataplane/cache"
	"ayana/internal/dataplane/edgeguard"
	"ayana/pkg/config"

	"golang.org/x/crypto/bcrypt"
)

/*
  The route steps beyond splitting and matching on a header:

  - match on path, method, query, visitor address, country or a time window (matches)
  - rewrite the path, set or remove headers on the request and the answer
  - failover, balance and retry, which keep a route up when a service is not
  - a rate limit, a login, a cache, a maintenance page and a waiting room for one route

  Steps with one cable pass the request on after doing their part. A step that answers by
  itself (a login prompt, the maintenance page) ends the request there.
*/

// prepare compiles what a step needs once per swap, so serving does no parsing.
func prepare(n *node, limiter func(nodeID string, rps, burst int) *edgeguard.Limiter) {
	c := n.cfg
	switch c.Kind {
	case config.NodeMatch:
		switch c.MatchOn {
		case config.MatchPath:
			n.paths = splitList(c.Value)
		case config.MatchMethod:
			n.methods = upperSet(splitList(c.Value))
		case config.MatchCountry:
			n.codes = upperSet(splitList(c.Value))
		case config.MatchIP:
			n.ips = edgeguard.ParseIPList(splitList(c.Value))
		case config.MatchSchedule:
			n.loc = time.UTC
			if c.TZ != "" {
				if l, err := time.LoadLocation(c.TZ); err == nil {
					n.loc = l
				}
			}
			n.from, n.to = clock(c.TimeFrom), clock(c.TimeTo)
			if len(c.Days) > 0 {
				n.days = map[time.Weekday]bool{}
				for _, d := range c.Days {
					n.days[time.Weekday(d)] = true
				}
			}
		}
	case config.NodeMaintenance:
		n.ips = edgeguard.ParseIPList(c.AllowIPs)
	case config.NodeBodyRewrite:
		prepareBody(n) // body.go
	case config.NodeLimit:
		if c.LimitRPS > 0 && limiter != nil {
			burst := max(c.LimitBurst, c.LimitRPS)
			n.limiter = limiter(c.ID, c.LimitRPS, burst)
		}
	}
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func upperSet(xs []string) map[string]bool {
	m := make(map[string]bool, len(xs))
	for _, x := range xs {
		m[strings.ToUpper(x)] = true
	}
	return m
}

// clock turns "09:30" into minutes after midnight.
func clock(s string) int {
	h, m, _ := strings.Cut(s, ":")
	hh, _ := strconv.Atoi(h)
	mm, _ := strconv.Atoi(m)
	return hh*60 + mm
}

/* ---------------- match ---------------- */

// matches reports whether a request takes a match step's branch.
func (rt *Router) matches(x *exchange, n *node, now time.Time) bool {
	c, r := n.cfg, x.r
	switch c.MatchOn {
	case config.MatchPath:
		return pathMatches(r.URL.Path, n.paths)
	case config.MatchMethod:
		return n.methods[r.Method]
	case config.MatchQuery:
		vs, ok := r.URL.Query()[c.Header]
		if !ok {
			return false
		}
		if c.Value == "" {
			return true
		}
		for _, v := range vs {
			if v == c.Value {
				return true
			}
		}
		return false
	case config.MatchIP:
		return n.ips.Contains(x.rec.ClientIP)
	case config.MatchCountry:
		return x.rec.Country != "" && n.codes[strings.ToUpper(x.rec.Country)]
	case config.MatchSchedule:
		return n.inWindow(now)
	}
	// A header, or a cookie of that name.
	if r.Header.Get(c.Header) == c.Value {
		return true
	}
	if ck, err := r.Cookie(c.Header); err == nil && ck.Value == c.Value {
		return true
	}
	return false
}

// pathMatches: "/api" covers /api and everything under /api/, never /apis; "/a*" any path
// starting with /a; "/" every path.
func pathMatches(path string, patterns []string) bool {
	for _, p := range patterns {
		switch {
		case p == "/":
			return true
		case strings.HasSuffix(p, "*"):
			if strings.HasPrefix(path, strings.TrimSuffix(p, "*")) {
				return true
			}
		default:
			base := strings.TrimSuffix(p, "/")
			if path == base || strings.HasPrefix(path, base+"/") {
				return true
			}
		}
	}
	return false
}

// inWindow: the time is inside the step's window on one of its days. A window that ends
// before it starts runs overnight (22:00 to 06:00).
func (n *node) inWindow(now time.Time) bool {
	t := now.In(n.loc)
	if n.days != nil && !n.days[t.Weekday()] {
		return false
	}
	m := t.Hour()*60 + t.Minute()
	if n.from < n.to {
		return m >= n.from && m < n.to
	}
	return m >= n.from || m < n.to
}

/* ---------------- the other steps ---------------- */

// next sends the request down a one-cable step's cable.
func (rt *Router) next(x *exchange, n *node, retryable bool) bool {
	if len(n.out) == 0 {
		if !retryable {
			rt.fail(x, http.StatusBadGateway, "no_route")
		}
		return true
	}
	x.rec.Edges = append(x.rec.Edges, n.out[0].id)
	return rt.walk(x, n.out[0].to, retryable)
}

func (rt *Router) step(x *exchange, n *node, retryable bool) bool {
	c := n.cfg
	switch c.Kind {
	case config.NodeRewrite:
		orig := x.r
		defer func() { x.r = orig }()
		r := orig.Clone(orig.Context())
		r.URL.Path, r.URL.RawPath = rewritePath(orig.URL.Path, c.StripPrefix, c.AddPrefix), ""
		x.r = r
		return rt.next(x, n, retryable)

	case config.NodeHeaders:
		orig, origW := x.r, x.w
		defer func() { x.r, x.w = orig, origW }()
		if len(c.SetRequest)+len(c.RemoveRequest) > 0 {
			r := orig.Clone(orig.Context())
			for _, h := range c.RemoveRequest {
				r.Header.Del(h)
			}
			for k, v := range c.SetRequest {
				r.Header.Set(k, v)
			}
			x.r = r
		}
		if len(c.SetResponse)+len(c.RemoveResponse) > 0 {
			x.w = &editWriter{ResponseWriter: origW, set: c.SetResponse, del: c.RemoveResponse}
		}
		return rt.next(x, n, retryable)

	case config.NodeBodyRewrite:
		return rt.bodyRewrite(x, n, retryable) // body.go

	case config.NodeFailover:
		if len(n.out) == 0 {
			return rt.next(x, n, retryable)
		}
		return rt.tryInOrder(x, n.out, len(n.out), retryable)

	case config.NodeBalance:
		return rt.balance(x, n, retryable)

	case config.NodeRetry:
		return rt.retry(x, n, retryable)

	case config.NodeLimit:
		if n.limiter != nil && !n.limiter.Allow(x.rec.ClientIP, time.Now()) {
			x.rec.Blocked = "rate_limit"
			x.w.Header().Set("Retry-After", "1")
			writeJSON(x.w, http.StatusTooManyRequests, map[string]string{"error": "rate_limited", "ray_id": x.rec.RayID})
			return false
		}
		return rt.next(x, n, retryable)

	case config.NodeLogin:
		if !n.signedIn(x.r) {
			x.rec.Blocked = "auth"
			x.w.Header().Set("WWW-Authenticate", `Basic realm="Restricted", charset="UTF-8"`)
			writeJSON(x.w, http.StatusUnauthorized, map[string]string{"error": "unauthorized", "ray_id": x.rec.RayID})
			return false
		}
		// The password was for this edge: the service behind it never sees it.
		orig := x.r
		defer func() { x.r = orig }()
		r := orig.Clone(orig.Context())
		r.Header.Del("Authorization")
		x.r = r
		return rt.next(x, n, retryable)

	case config.NodeCache:
		return rt.cacheStep(x, n, retryable)

	case config.NodeMaintenance:
		if len(n.out) > 0 && n.ips.Contains(x.rec.ClientIP) {
			return rt.next(x, n, retryable)
		}
		msg := strings.TrimSpace(c.MockBody)
		if msg == "" {
			msg = "We are doing some maintenance and will be back shortly."
		}
		x.rec.Upstream = "maintenance"
		h := x.w.Header()
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("Cache-Control", "no-store")
		h.Set("Retry-After", "300")
		x.w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(x.w, page("Back soon", htmlText(msg)))
		return false

	case config.NodeWaitroom:
		if n.active.Add(1) > int64(c.MaxActive) {
			n.active.Add(-1)
			x.rec.Upstream = "waiting room"
			h := x.w.Header()
			h.Set("Content-Type", "text/html; charset=utf-8")
			h.Set("Cache-Control", "no-store")
			h.Set("Retry-After", "10")
			h.Set("Refresh", "10")
			x.w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(x.w, page("You are in line", "It is busy right now. This page tries again by itself in a few seconds."))
			return false
		}
		defer n.active.Add(-1)
		return rt.next(x, n, retryable)
	}
	rt.fail(x, http.StatusBadGateway, "no_route")
	return true
}

// rewritePath removes strip from the front of p (only on a whole segment) and puts add there.
func rewritePath(p, strip, add string) string {
	if s := strings.TrimSuffix(strip, "/"); s != "" && (p == s || strings.HasPrefix(p, s+"/")) {
		p = strings.TrimPrefix(p, s)
	}
	if p == "" || p[0] != '/' {
		p = "/" + p
	}
	if a := strings.TrimSuffix(add, "/"); a != "" {
		if p == "/" {
			return a + "/"
		}
		p = a + p
	}
	return p
}

func htmlText(s string) string {
	r := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
	return r.Replace(s)
}

// balance spreads requests over every cable whose service is up; when one fails, one other
// gets the request.
func (rt *Router) balance(x *exchange, n *node, retryable bool) bool {
	now := time.Now()
	var cands []*link
	for _, l := range n.out {
		if rt.reachable(l.to, now) {
			cands = append(cands, l)
		}
	}
	if len(cands) == 0 {
		if len(n.out) == 0 {
			return rt.next(x, n, retryable)
		}
		if !retryable {
			rt.fail(x, http.StatusServiceUnavailable, "no_healthy_upstream")
		}
		return true
	}
	first := 0
	switch n.cfg.Balance {
	case config.BalanceRandom:
		first = mrand.IntN(len(cands))
	case config.BalanceSticky:
		h := fnv.New32a()
		_, _ = h.Write([]byte(x.rec.ClientIP))
		first = int(h.Sum32() % uint32(len(cands)))
	case config.BalanceLeastConn:
		best := int64(-1)
		for i, l := range cands {
			busy := int64(0)
			if t := rt.pool.Get(l.to.key); l.to.cfg.Kind == config.NodeUpstream && t != nil {
				busy = t.InFlight()
			}
			if best < 0 || busy < best {
				best, first = busy, i
			}
		}
	default: // round robin
		first = int((n.rr.Add(1) - 1) % uint64(len(cands)))
	}
	order := append([]*link{cands[first]}, append(append([]*link{}, cands[:first]...), cands[first+1:]...)...)
	return rt.tryInOrder(x, order, 2, retryable)
}

// retry sends the request on again after a 502/503/504, up to Retries more times, each try
// with its own time limit. Only requests that are safe to repeat are tried again.
func (rt *Router) retry(x *exchange, n *node, retryable bool) bool {
	if len(n.out) == 0 {
		return rt.next(x, n, retryable)
	}
	c, l := n.cfg, n.out[0]
	tries := c.Retries + 1
	switch x.r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions, http.MethodPut, http.MethodDelete:
	default:
		tries = 1 // a POST might be done twice
	}
	if !x.replayable() {
		tries = 1
	}
	orig := x.r
	defer func() { x.r = orig }()
	x.rec.Edges = append(x.rec.Edges, l.id)
	for i := 0; i < tries; i++ {
		last := i == tries-1
		x.r = orig
		cancel := context.CancelFunc(func() {})
		if c.TimeoutMs > 0 {
			var ctx context.Context
			ctx, cancel = context.WithTimeout(orig.Context(), time.Duration(c.TimeoutMs)*time.Millisecond)
			x.r = orig.WithContext(ctx)
		}
		failed := rt.walk(x, l.to, !last || retryable)
		cancel()
		if !failed || last {
			return failed
		}
		// A short pause, longer each time; stop if the visitor has gone.
		select {
		case <-time.After(time.Duration(50*(i+1)) * time.Millisecond):
		case <-orig.Context().Done():
			return true
		}
	}
	return true
}

// signedIn checks the login step's username and password. A pair that passed is remembered
// for a few minutes, so bcrypt runs once per visitor rather than on every request.
func (n *node) signedIn(r *http.Request) bool {
	user, pw, ok := r.BasicAuth()
	if !ok || n.cfg.LoginHash == "" || subtle.ConstantTimeCompare([]byte(user), []byte(n.cfg.LoginUser)) != 1 {
		return false
	}
	sum := sha256.Sum256([]byte(user + "\x00" + pw + "\x00" + n.cfg.LoginHash))
	key := hex.EncodeToString(sum[:])
	now := time.Now()
	n.loginMu.Lock()
	until, seen := n.logins[key]
	n.loginMu.Unlock()
	if seen && now.Before(until) {
		return true
	}
	if bcrypt.CompareHashAndPassword([]byte(n.cfg.LoginHash), []byte(pw)) != nil {
		return false
	}
	n.loginMu.Lock()
	if n.logins == nil || len(n.logins) > 1000 {
		n.logins = map[string]time.Time{}
	}
	n.logins[key] = now.Add(5 * time.Minute)
	n.loginMu.Unlock()
	return true
}

// cacheStep keeps the answers that come back through it, for GET and HEAD from visitors who
// are not signed in, the same way the site cache does.
func (rt *Router) cacheStep(x *exchange, n *node, retryable bool) bool {
	if !cache.Eligible(x.r, nil) {
		return rt.next(x, n, retryable)
	}
	siteID := x.site.d.ID
	key := cache.Key(siteID+"#"+n.cfg.ID, x.origin.Host, x.r)
	if e, ok := rt.cache.Get(key); ok {
		rt.replay(x, e, "HIT")
		return false
	}
	limit := x.site.d.Pipeline.Cache.MaxBodyKB << 10
	if limit <= 0 {
		limit = 512 << 10
	}
	if x.rec.Cache == "" {
		x.rec.Cache = "MISS"
		rt.cache.Count(siteID, "MISS")
		x.w.Header().Set("Ayana-Cache", "MISS")
	}
	origW := x.w
	capture := cache.NewRecorder(origW, limit)
	capture.On = x.r.Method == http.MethodGet
	x.w = capture
	failed := rt.next(x, n, retryable)
	x.w = origW
	if !failed {
		if e := capture.Entry(); e != nil {
			rt.cache.Put(siteID, key, x.r.URL.RequestURI(), e, time.Duration(n.cfg.CacheTTLS)*time.Second)
		}
	}
	return failed
}

// editWriter changes the answer's headers just before they go out: after the service has
// set its own, so a header it sends can be removed or replaced.
type editWriter struct {
	http.ResponseWriter
	set   map[string]string
	del   []string
	wrote bool
}

func (e *editWriter) WriteHeader(code int) {
	if !e.wrote && code >= 200 {
		e.wrote = true
		h := e.ResponseWriter.Header()
		for _, k := range e.del {
			h.Del(k)
		}
		for k, v := range e.set {
			h.Set(k, v)
		}
	}
	e.ResponseWriter.WriteHeader(code)
}

func (e *editWriter) Write(p []byte) (int, error) {
	if !e.wrote {
		e.WriteHeader(http.StatusOK)
	}
	return e.ResponseWriter.Write(p)
}

func (e *editWriter) Flush() {
	if f, ok := e.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (e *editWriter) Unwrap() http.ResponseWriter { return e.ResponseWriter }
