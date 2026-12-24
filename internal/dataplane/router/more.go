package router

import (
	"net/http"
	"strings"
	"time"
)

/* Smaller steps: an address allow list, query parameters, a queue in front of a slow service,
   and the cache standing in for a failing one. */

// allowStep lets the listed addresses go on and turns everyone else away.
func (rt *Router) allowStep(x *exchange, n *node, retryable bool) bool {
	if !n.ips.Contains(x.rec.ClientIP) {
		x.rec.Blocked = "address"
		writeJSON(x.w, http.StatusForbidden, map[string]string{"error": "forbidden", "ray_id": x.rec.RayID})
		return false
	}
	return rt.next(x, n, retryable)
}

// staleGuard holds back a 5xx answer, so the cache can send the older good one in its place.
// Anything else goes straight through.
type staleGuard struct {
	http.ResponseWriter
	head          http.Header // the answer's headers, until it is known to be kept
	failed, wrote bool
}

func (g *staleGuard) Header() http.Header {
	if g.wrote {
		return g.ResponseWriter.Header()
	}
	return g.head
}

func (g *staleGuard) WriteHeader(code int) {
	if g.wrote || g.failed {
		return
	}
	if code >= 500 {
		g.failed = true
		return
	}
	h := g.ResponseWriter.Header()
	for k := range h {
		if _, ok := g.head[k]; !ok {
			delete(h, k)
		}
	}
	for k, v := range g.head {
		h[k] = v
	}
	g.wrote = code >= 200
	g.ResponseWriter.WriteHeader(code)
}

func (g *staleGuard) Write(p []byte) (int, error) {
	if !g.wrote && !g.failed {
		g.WriteHeader(http.StatusOK)
	}
	if g.failed {
		return len(p), nil
	}
	return g.ResponseWriter.Write(p)
}

func (g *staleGuard) Flush() {
	if f, ok := g.ResponseWriter.(http.Flusher); ok && g.wrote {
		f.Flush()
	}
}

// queueStep lets at most MaxActive requests go on at once. One more waits up to TimeoutMs for
// a place, then is told the site is busy.
func (rt *Router) queueStep(x *exchange, n *node, retryable bool) bool {
	select {
	case n.slots <- struct{}{}:
	default:
		wait := time.NewTimer(time.Duration(n.cfg.TimeoutMs) * time.Millisecond)
		defer wait.Stop()
		select {
		case n.slots <- struct{}{}:
		case <-x.r.Context().Done():
			return true
		case <-wait.C:
			x.rec.Blocked = "busy"
			x.w.Header().Set("Retry-After", "2")
			writeJSON(x.w, http.StatusServiceUnavailable, map[string]string{"error": "busy", "ray_id": x.rec.RayID})
			return false
		}
	}
	defer func() { <-n.slots }()
	return rt.next(x, n, retryable)
}

// queryStep changes the query on the way in. Untouched, a query is passed on as it came.
func (rt *Router) queryStep(x *exchange, n *node, retryable bool) bool {
	orig := x.r
	q := orig.URL.Query()
	changed := false
	for _, name := range n.cfg.RemoveQuery {
		prefix, wild := strings.CutSuffix(name, "*")
		for k := range q {
			if k == name || wild && strings.HasPrefix(k, prefix) {
				delete(q, k)
				changed = true
			}
		}
	}
	for k, v := range n.cfg.SetQuery {
		q.Set(k, v)
		changed = true
	}
	if !changed {
		return rt.next(x, n, retryable)
	}
	defer func() { x.r = orig }()
	r := orig.Clone(orig.Context())
	r.URL.RawQuery = q.Encode()
	x.r = r
	return rt.next(x, n, retryable)
}
