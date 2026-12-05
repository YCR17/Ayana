package router

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
)

/*
  Loops: a site sent back to this same edge, directly (a service at ayana:80 or the edge's own
  domain) or through other proxies, would pass the request round and round until something
  times out. Every request this edge sends on carries Ayana-Hop: TOKEN:N, where TOKEN is secret
  to this process and N counts its passes through here. A request that arrives already counting
  MaxHops passes is answered 508 Loop Detected at once.

  One pass back is allowed (site A → this edge → site B is a chain, not a loop); a loop shows up
  on the next. Marks from other Ayana edges are kept, so a loop through two edges is caught too.
  The token can't be guessed from outside, so nobody can make a visitor's request look looped.
*/

// HopHeader carries each edge's pass count on requests sent on to services.
const HopHeader = "Ayana-Hop"

// MaxHops is how many passes through this edge a request may already have made.
const MaxHops = 2

func newLoopToken() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// hopsSeen says how many times r has already passed through this edge.
func (rt *Router) hopsSeen(h http.Header) int {
	for _, v := range h.Values(HopHeader) {
		for _, part := range strings.Split(v, ",") {
			tok, n, ok := strings.Cut(strings.TrimSpace(part), ":")
			if ok && subtle.ConstantTimeCompare([]byte(tok), []byte(rt.loopToken)) == 1 {
				if c, err := strconv.Atoi(n); err == nil && c > 0 {
					return c
				}
			}
		}
	}
	return 0
}

// markHop writes this edge's count on a request going out, keeping other edges' marks.
func (rt *Router) markHop(h http.Header, seen int) {
	var keep []string
	for _, v := range h.Values(HopHeader) {
		for _, part := range strings.Split(v, ",") {
			part = strings.TrimSpace(part)
			if tok, _, ok := strings.Cut(part, ":"); ok && tok != rt.loopToken && tok != "" {
				keep = append(keep, part)
			}
		}
	}
	h.Del(HopHeader)
	for _, k := range keep {
		h.Add(HopHeader, k)
	}
	h.Add(HopHeader, rt.loopToken+":"+strconv.Itoa(seen+1))
}

// LoopProbe is a header that makes this edge answer 508 at once if a request carrying it
// reaches it: the API's Test connection sends it, to tell "that address is this edge itself".
func (rt *Router) LoopProbe() (name, value string) {
	return HopHeader, rt.loopToken + ":" + strconv.Itoa(MaxHops)
}

// looped answers a request that has come round to this edge once too often.
func (rt *Router) looped(w http.ResponseWriter, ray string) {
	writeJSON(w, http.StatusLoopDetected, map[string]string{
		"error":  "loop_detected",
		"detail": "this request came back to the same Ayana edge: a site or service points at the edge itself",
		"ray_id": ray,
	})
}
