package router

import (
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ayana/internal/dataplane/edgeguard"
	"ayana/pkg/config"
)

/*
  The ban step: whoever asks for a decoy path no real visitor would (/.env, /.git/config, …),
  or keeps getting refused (401, 403, 404, the firewall), is caught and kept off for a while.

  A step has two cables. The plain one is the way on for everybody else. What is caught goes
  down the "caught" cable, to a service, a fixed answer, anything; with no such cable it gets
  the usual refusal. The list of who is banned lives here, not in the step, so a change to a
  route does not let anyone off.
*/

const (
	banListLimit = 20000       // addresses kept per step
	strikeWindow = time.Minute // how long bad answers add up
	maxTarpits   = 200         // slow answers at once, across the edge
)

type banEntry struct {
	Since  time.Time
	Until  time.Time
	Reason string
	Hits   int // requests caught while it lasted, the first included
}

// BanInfo is one banned visitor, for the dashboard.
type BanInfo struct {
	Node   string    `json:"node"`
	IP     string    `json:"ip"`
	Reason string    `json:"reason"`
	Since  time.Time `json:"since"`
	Until  time.Time `json:"until"`
	Hits   int       `json:"hits"`
}

type strikeCount struct {
	n     int
	first time.Time
}

type banList struct {
	mu      sync.Mutex
	banned  map[string]*banEntry
	strikes map[string]*strikeCount
}

func newBanList() *banList {
	return &banList{banned: map[string]*banEntry{}, strikes: map[string]*strikeCount{}}
}

// active says whether ip is banned now, and counts the request that asked.
func (b *banList) active(ip string, now time.Time) (banEntry, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.banned[ip]
	if e == nil {
		return banEntry{}, false
	}
	if !now.Before(e.Until) {
		delete(b.banned, ip)
		return banEntry{}, false
	}
	e.Hits++
	return *e, true
}

// add bans ip for d (a visitor already banned keeps the later end).
func (b *banList) add(ip, reason string, d time.Duration, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if e := b.banned[ip]; e != nil && now.Before(e.Until) {
		if until := now.Add(d); until.After(e.Until) {
			e.Until = until
		}
		return
	}
	if len(b.banned) >= banListLimit {
		b.makeRoom(now)
	}
	b.banned[ip] = &banEntry{Since: now, Until: now.Add(d), Reason: reason, Hits: 1}
	delete(b.strikes, ip)
}

// makeRoom drops the bans that ended, and if that is not enough the tenth that end first.
func (b *banList) makeRoom(now time.Time) {
	for ip, e := range b.banned {
		if !now.Before(e.Until) {
			delete(b.banned, ip)
		}
	}
	if len(b.banned) < banListLimit {
		return
	}
	type end struct {
		ip    string
		until time.Time
	}
	ends := make([]end, 0, len(b.banned))
	for ip, e := range b.banned {
		ends = append(ends, end{ip, e.Until})
	}
	sort.Slice(ends, func(i, j int) bool { return ends[i].until.Before(ends[j].until) })
	for _, e := range ends[:len(ends)/10+1] {
		delete(b.banned, e.ip)
	}
}

// strike counts one bad answer to ip; true once it has had n within the window.
func (b *banList) strike(ip string, n int, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.strikes[ip]
	if s == nil || now.Sub(s.first) > strikeWindow {
		if len(b.strikes) >= banListLimit {
			clear(b.strikes)
		}
		s = &strikeCount{first: now}
		b.strikes[ip] = s
	}
	s.n++
	return s.n >= n
}

func (b *banList) remove(ip string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.banned[ip]
	delete(b.banned, ip)
	delete(b.strikes, ip)
	return ok
}

func (b *banList) list(node string, now time.Time) []BanInfo {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]BanInfo, 0, len(b.banned))
	for ip, e := range b.banned {
		if now.Before(e.Until) {
			out = append(out, BanInfo{Node: node, IP: ip, Reason: e.Reason, Since: e.Since, Until: e.Until, Hits: e.Hits})
		}
	}
	return out
}

/* ---------------- the router's lists ---------------- */

// banListFor is the list of one ban step, kept across swaps.
func (rt *Router) banListFor(key string) *banList {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.bans == nil {
		rt.bans = map[string]*banList{}
	}
	b := rt.bans[key]
	if b == nil {
		b = newBanList()
		rt.bans[key] = b
	}
	return b
}

// keepBans forgets the lists of steps that are gone.
func (rt *Router) keepBans(used map[string]bool) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	for k := range rt.bans {
		if !used[k] {
			delete(rt.bans, k)
		}
	}
}

// Bans lists who is banned now on a site, soonest to end last.
func (rt *Router) Bans(siteID string) []BanInfo {
	prefix := siteID + "/"
	rt.mu.Lock()
	lists := map[string]*banList{}
	for k, b := range rt.bans {
		if strings.HasPrefix(k, prefix) {
			lists[strings.TrimPrefix(k, prefix)] = b
		}
	}
	rt.mu.Unlock()
	now := time.Now()
	out := []BanInfo{}
	for node, b := range lists {
		out = append(out, b.list(node, now)...)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Until.After(out[j].Until) })
	return out
}

// Unban lets one visitor off a ban step's list.
func (rt *Router) Unban(siteID, nodeID, ip string) bool {
	rt.mu.Lock()
	b := rt.bans[siteID+"/"+nodeID]
	rt.mu.Unlock()
	return b != nil && b.remove(ip)
}

/* ---------------- the step ---------------- */

var tarpits atomic.Int64

func banFor(n *node) time.Duration {
	m := n.cfg.BanMinutes
	if m <= 0 {
		m = config.BanDefaultMinutes
	}
	return time.Duration(min(m, config.BanMaxMinutes)) * time.Minute
}

// banStep: a visitor asking for a decoy path, or one already banned, is caught; everyone else
// goes on down the plain cable. A step that has strikes to count is watched until the answer is
// known (settle).
func (rt *Router) banStep(x *exchange, n *node, retryable bool) bool {
	ip := x.rec.ClientIP
	if n.ips.Contains(ip) || n.bans == nil {
		return rt.follow(x, branchOf(n, ""), retryable)
	}
	now := time.Now()
	if _, banned := n.bans.active(ip, now); banned {
		return rt.caught(x, n, "banned", retryable)
	}
	if pathMatches(x.r.URL.Path, n.paths) {
		n.bans.add(ip, "asked for "+clipPath(x.r.URL.Path), banFor(n), now)
		return rt.caught(x, n, "honeypot", retryable)
	}
	if n.cfg.BanStrikes > 0 {
		x.watch = append(x.watch, n)
	}
	return rt.follow(x, branchOf(n, ""), retryable)
}

func clipPath(p string) string {
	if len(p) > 80 {
		return p[:80] + "…"
	}
	return p
}

// caught sends a caught request down the "caught" cable, telling the far end why (headers
// X-Ayana-Caught: honeypot or banned, and X-Ayana-Ban-Step). With no cable, or the far end
// down, or the ban set to refuse, it gets the step's own answer: after the tarpit delay, 404 for
// a decoy and 403 for someone banned.
func (rt *Router) caught(x *exchange, n *node, why string, retryable bool) bool {
	x.rec.Blocked = "ban" // counted as a check either way, even when the far end answers
	if l := branchOf(n, config.BranchCaught); l != nil && !(why == "banned" && n.cfg.BanRefuse) && rt.reachable(l.to, time.Now()) {
		orig := x.r
		defer func() { x.r = orig }()
		r := orig.Clone(orig.Context())
		r.Header.Set("X-Ayana-Caught", why)
		r.Header.Set("X-Ayana-Ban-Step", n.cfg.ID)
		x.r = r
		return rt.follow(x, l, retryable)
	}
	if d := time.Duration(min(n.cfg.BanTarpitSec, config.BanMaxTarpitSec)) * time.Second; d > 0 && why == "honeypot" && tarpits.Add(1) <= maxTarpits {
		select {
		case <-time.After(d):
		case <-x.r.Context().Done():
		}
		tarpits.Add(-1)
	} else if d > 0 && why == "honeypot" {
		tarpits.Add(-1) // too many already waiting: this one is answered at once
	}
	if why == "banned" {
		writeJSON(x.w, http.StatusForbidden, map[string]string{"error": "banned", "ray_id": x.rec.RayID})
	} else {
		writeJSON(x.w, http.StatusNotFound, map[string]string{"error": "not_found", "ray_id": x.rec.RayID})
	}
	return false
}

// settle runs when a request is done: for each ban step it passed that counts strikes, a bad
// answer (401, 403, 404, or the firewall's) is one, and enough of them in a minute is a ban.
func (rt *Router) settle(x *exchange, status int) {
	if len(x.watch) == 0 {
		return
	}
	if !slices.Contains([]int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound}, status) && x.rec.Blocked != "waf" {
		return
	}
	now, ip := time.Now(), x.rec.ClientIP
	for _, n := range x.watch {
		if n.bans.strike(ip, n.cfg.BanStrikes, now) {
			n.bans.add(ip, fmt.Sprintf("%d refused answers in a minute", n.cfg.BanStrikes), banFor(n), now)
		}
	}
}

// prepareBan compiles what a ban step needs once per swap.
func prepareBan(n *node, p prep) {
	c := n.cfg
	n.ips = edgeguard.ParseIPList(c.AllowIPs)
	n.paths = c.BanPaths
	if len(n.paths) == 0 {
		n.paths = config.BanDefaultPaths
	}
	if p.bans != nil {
		n.bans = p.bans(c.ID)
	}
}
