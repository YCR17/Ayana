package router

import (
	"net/http"
	"strings"
)

/* Steps that stand on their own: an address allow list and query parameters. */

// allowStep lets the listed addresses go on and turns everyone else away.
func (rt *Router) allowStep(x *exchange, n *node, retryable bool) bool {
	if !n.ips.Contains(x.rec.ClientIP) {
		x.rec.Blocked = "address"
		writeJSON(x.w, http.StatusForbidden, map[string]string{"error": "forbidden", "ray_id": x.rec.RayID})
		return false
	}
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
