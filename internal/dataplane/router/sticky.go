package router

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"hash/fnv"
	mrand "math/rand/v2"
	"net/http"
	"strings"
	"time"
)

/*
  A split that keeps a visitor on the same cable ("sticky"), by address or by cookie.

  By address: the visitor's address (the one the edge worked out, never a header a client
  sends) picks the cable, the same one while the cables stay as they are.

  By cookie: the cookie names the cable AND carries a signature only this edge can make
  (HMAC with a secret made when the edge starts, bound to the site, the step and the cable).
  A cookie a client writes or changes does not verify and is ignored: the visitor is placed
  by chance again, as if there were none. A cookie that names a cable that is gone, off or
  down is ignored the same way. The cookie is HttpOnly, never passed on to the service, and
  after a restart old cookies stop verifying, so visitors are placed anew once.
*/

const stickyDays = 30

func newStickyKey() []byte {
	k := make([]byte, 32)
	_, _ = rand.Read(k)
	return k
}

func (rt *Router) stickySign(siteID, nodeID, linkID string) string {
	m := hmac.New(sha256.New, rt.stickyKey)
	m.Write([]byte(siteID + "\x00" + nodeID + "\x00" + linkID))
	return hex.EncodeToString(m.Sum(nil)[:16])
}

func stickyName(nodeID string) string {
	h := sha256.Sum256([]byte(nodeID))
	return "ayana_s_" + hex.EncodeToString(h[:4])
}

// stickyFrom reads the cable a verified cookie names; false for anything else.
func (rt *Router) stickyFrom(x *exchange, n *node, cands []*link) (*link, bool) {
	c, err := x.r.Cookie(stickyName(n.cfg.ID))
	if err != nil {
		return nil, false
	}
	i := strings.LastIndexByte(c.Value, '.')
	if i <= 0 {
		return nil, false
	}
	id, sig := c.Value[:i], c.Value[i+1:]
	want := rt.stickySign(x.site.d.ID, n.cfg.ID, id)
	if !hmac.Equal([]byte(sig), []byte(want)) {
		return nil, false
	}
	for _, l := range cands {
		if l.id == id {
			return l, true
		}
	}
	return nil, false
}

// stickyPick chooses the cable for a visitor of a sticky split: where they were put before, or
// a new place by weight (the same for one address, when it is by address).
func (rt *Router) stickyPick(x *exchange, n *node, cands []*link, total int) *link {
	if n.cfg.StickyBy == "cookie" {
		name := stickyName(n.cfg.ID)
		l, ok := rt.stickyFrom(x, n, cands)
		if !ok {
			l = byWeight(cands, mrandN(total))
			http.SetCookie(x.w, &http.Cookie{
				Name: name, Value: l.id + "." + rt.stickySign(x.site.d.ID, n.cfg.ID, l.id),
				Path: "/", MaxAge: stickyDays * 24 * 3600, Expires: time.Now().Add(stickyDays * 24 * time.Hour),
				HttpOnly: true, Secure: x.origin.Scheme == "https", SameSite: http.SameSiteLaxMode,
			})
		}
		dropCookie(x.r, name) // the service never sees it
		return l
	}
	h := fnv.New64a()
	_, _ = h.Write([]byte(n.cfg.ID + "\x00" + x.rec.ClientIP))
	return byWeight(cands, int(h.Sum64()%uint64(total)))
}

// byWeight walks the cables until the weights add up past pick.
func byWeight(cands []*link, pick int) *link {
	for _, l := range cands {
		if pick < l.weight {
			return l
		}
		pick -= l.weight
	}
	return cands[0]
}

// dropCookie takes one cookie out of the request, leaving the others.
func dropCookie(r *http.Request, name string) {
	cs := r.Cookies()
	if len(cs) == 0 {
		return
	}
	r.Header.Del("Cookie")
	for _, c := range cs {
		if c.Name != name {
			r.AddCookie(c)
		}
	}
}

// ownHeaders are what only this edge may say to a service; a visitor's copies are dropped.
var ownHeaders = []string{"X-Ayana-Caught", "X-Ayana-Ban-Step", ClientCertHeader}

func dropOwnHeaders(h http.Header) {
	for _, k := range ownHeaders {
		h.Del(k)
	}
}

func mrandN(n int) int { return mrand.IntN(n) }
