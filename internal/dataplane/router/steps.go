package router

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/hex"
	"hash/fnv"
	"io"
	mrand "math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ayana/internal/dataplane/auth"
	"ayana/internal/dataplane/cache"
	"ayana/internal/dataplane/edgeguard"
	"ayana/internal/dataplane/sanitizer"
	"ayana/internal/dataplane/waf"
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
func prepare(n *node, p prep) {
	c := n.cfg
	switch c.Kind {
	case config.NodeLogin:
		n.ips = edgeguard.ParseIPList(c.AllowIPs)
	case config.NodeFirewall:
		n.ips = edgeguard.ParseIPList(c.AllowIPs)
		if c.WAF != nil && p.firewall != nil && c.State == config.StateOn {
			w := *c.WAF
			w.Enabled = true
			n.fw = p.firewall(w)
		}
	case config.NodeGeo:
		if c.Geo != nil {
			n.ips = edgeguard.ParseIPList(c.Geo.AllowIP)
		}
	case config.NodeMatch:
		switch c.MatchOn {
		case config.MatchPath:
			n.paths = splitList(c.Value)
		case config.MatchMethod:
			n.methods = upperSet(splitList(c.Value))
		case config.MatchCountry:
			n.codes = upperSet(splitList(c.Value))
		case config.MatchOrigin:
			n.origins = map[string]bool{}
			for _, k := range splitList(c.Value) {
				n.origins[strings.ToLower(k)] = true
			}
			n.ips = edgeguard.ParseIPList(c.ConnFrom)
			if len(c.TunnelFrom) > 0 {
				l := edgeguard.ParseIPList(c.TunnelFrom)
				n.tunnels = &l
			}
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
	case config.NodeMaintenance, config.NodeAllow:
		n.ips = edgeguard.ParseIPList(c.AllowIPs)
	case config.NodeClientCert:
		pool := x509.NewCertPool()
		if pool.AppendCertsFromPEM([]byte(c.CAPEM)) {
			n.roots = pool
		}
	case config.NodeQueue:
		n.slots = make(chan struct{}, max(c.MaxActive, 1))
	case config.NodeSwitch:
		loc := time.UTC
		if c.TZ != "" {
			if l, err := time.LoadLocation(c.TZ); err == nil {
				loc = l
			}
		}
		for _, t := range c.Schedule {
			w := &node{key: t.Exit, loc: loc, from: clock(t.From), to: clock(t.To)}
			if len(t.Days) > 0 {
				w.days = map[time.Weekday]bool{}
				for _, d := range t.Days {
					w.days[time.Weekday(d)] = true
				}
			}
			n.times = append(n.times, w)
		}
	case config.NodeBan:
		prepareBan(n, p) // bans.go
	case config.NodeCORS:
		prepareCORS(n) // extras.go
	case config.NodeBodyRewrite:
		prepareBody(n) // body.go
	case config.NodeLimit:
		n.ips = edgeguard.ParseIPList(c.AllowIPs)
		if c.LimitRPS > 0 && p.limiter != nil {
			burst := max(c.LimitBurst, c.LimitRPS)
			n.limiter = p.limiter(c.ID, c.LimitRPS, burst)
		}
	}
}

func isEnd(k config.NodeKind) bool {
	return k == config.NodeUpstream || k == config.NodeTunnel || k == config.NodeMock || k == config.NodeRedirect || k == config.NodeStatic
}

/* ---------------- a step switched off ---------------- */

// switchedOff ends a request at a step that is off and blocks: 503, unless something further
// up can still try another way (a failover, a split), which it then does.
func (rt *Router) switchedOff(x *exchange, n *node, retryable bool) bool {
	if !retryable {
		x.rec.Blocked = "off"
		x.w.Header().Set("Retry-After", "60")
		writeJSON(x.w, http.StatusServiceUnavailable, map[string]string{"error": "step_off", "step": n.cfg.ID, "ray_id": x.rec.RayID})
	}
	return true
}

// passBy sends a request past a step that is off and lets traffic through, as if the step
// were not there: a one-way step's cable; a match's or a condition's way for everything
// else; a copy's way on, without copying; for a split or a balancer, the cable picked for
// that (PassTo), else a split's biggest share or a balancer's first cable; a failover's main.
func (rt *Router) passBy(x *exchange, n *node, retryable bool) bool {
	switch n.cfg.Kind {
	case config.NodeSwitch:
		return rt.follow(x, activeOf(n, time.Now()), retryable) // it only ever points; off changes nothing
	case config.NodeMatch:
		if l := branchOf(n, config.BranchElse); l != nil {
			return rt.follow(x, l, retryable)
		}
	case config.NodeCondition:
		return rt.follow(x, branchOf(n, config.BranchElse), retryable)
	case config.NodeBan:
		return rt.follow(x, branchOf(n, ""), retryable) // the caught cable is for nobody now
	case config.NodeMirror:
		if l := branchOf(n, ""); l != nil {
			return rt.follow(x, l, retryable)
		}
		return rt.follow(x, nil, retryable)
	case config.NodeSplitter, config.NodeBalance:
		var pick *link
		for _, l := range n.out {
			if l.id == n.cfg.PassTo {
				pick = l
				break
			}
		}
		if pick == nil {
			for _, l := range n.out {
				if pick == nil || n.cfg.Kind == config.NodeSplitter && l.weight > pick.weight {
					pick = l
				}
			}
		}
		return rt.follow(x, pick, retryable)
	}
	return rt.next(x, n, retryable)
}

// activeOf is the cable a switch takes now: the exit of the first of its times this moment
// falls in, else the one picked by hand; nil when neither leads anywhere.
func activeOf(n *node, now time.Time) *link {
	want := n.cfg.Active
	for _, t := range n.times {
		if t.inWindow(now) {
			want = t.key
			break
		}
	}
	for _, l := range n.out {
		if l.id == want {
			return l
		}
	}
	return nil
}

// condition sends a request down the cable of the first rule it fits, after that rule's
// steps; one that fits none goes down the "else" cable. A match step switched off inside a
// rule is left out of it; a rule switched off is skipped.
func (rt *Router) condition(x *exchange, n *node, retryable bool) bool {
	now := time.Now()
	for _, r := range n.rows {
		if r.cfg.State != config.StateOn || !rt.fits(x, r, now) {
			continue
		}
		if r.first != nil {
			return rt.walk(x, r.first, retryable)
		}
		return rt.follow(x, branchOf(n, r.cfg.ID), retryable)
	}
	return rt.follow(x, branchOf(n, config.BranchElse), retryable)
}

func (rt *Router) fits(x *exchange, r *rule, now time.Time) bool {
	for _, m := range r.match {
		if m.cfg.State != config.StateOn {
			continue
		}
		if !rt.matches(x, m, now) {
			return false
		}
	}
	return true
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
	case config.MatchOrigin:
		// By where it came from, or by the address the connection itself comes from.
		kind := x.origin.Kind()
		byAddress := n.origins[config.OriginAddress] && n.ips.Contains(x.origin.Peer)
		if kind == config.OriginTunnel && n.tunnels != nil && !n.tunnels.Contains(x.origin.Peer) {
			// Headers that say "through a tunnel", from a connection that is not the tunnel.
			return byAddress
		}
		return n.origins[kind] || byAddress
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

/* ---------------- a match or a copy in the middle of a route ---------------- */

// branchOf is the step's cable with that branch ("" = the plain one).
func branchOf(n *node, branch string) *link {
	for _, l := range n.out {
		if l.branch == branch {
			return l
		}
	}
	return nil
}

// follow sends the request down one cable, or fails it when there is none.
func (rt *Router) follow(x *exchange, l *link, retryable bool) bool {
	if l == nil {
		if !retryable {
			rt.fail(x, http.StatusBadGateway, "no_route")
		}
		return true
	}
	x.rec.Edges = append(x.rec.Edges, l.id)
	return rt.walk(x, l.to, retryable)
}

// matchStep: a match further along a route decides there. Requests that match take its plain
// cable; the rest take its "else" cable. While it has only one of them, it is the way for all.
func (rt *Router) matchStep(x *exchange, n *node, retryable bool) bool {
	yes, no := branchOf(n, ""), branchOf(n, config.BranchElse)
	switch {
	case yes == nil:
		return rt.follow(x, no, retryable)
	case no == nil:
		return rt.follow(x, yes, retryable)
	case rt.matches(x, n, time.Now()):
		return rt.follow(x, yes, retryable)
	default:
		return rt.follow(x, no, retryable)
	}
}

// mirrorStep: a shadow copy further along a route copies the request down its "copy" cable,
// then sends it on down its plain cable.
func (rt *Router) mirrorStep(x *exchange, n *node, retryable bool) bool {
	if c := branchOf(n, config.BranchCopy); c != nil {
		x.rec.Edges = append(x.rec.Edges, c.id)
		rt.mirror(x, n, c)
	}
	return rt.follow(x, branchOf(n, ""), retryable)
}

/* ---------------- the other steps ---------------- */

// next sends the request down a one-cable step's cable.
func (rt *Router) next(x *exchange, n *node, retryable bool) bool {
	if len(n.out) == 0 && n.exitOf != nil {
		// The last step of a condition's rule: out down that rule's cable.
		return rt.follow(x, branchOf(n.exitOf, n.exitBranch), retryable)
	}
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
		if n.limiter != nil && !n.ips.Contains(x.rec.ClientIP) && !n.limiter.Allow(limitKey(x, c), time.Now()) {
			status := c.LimitStatus
			if status == 0 {
				status = http.StatusTooManyRequests
			}
			x.rec.Blocked = "rate_limit"
			x.w.Header().Set("Retry-After", "1")
			writeJSON(x.w, status, map[string]string{"error": "rate_limited", "ray_id": x.rec.RayID})
			return false
		}
		return rt.next(x, n, retryable)

	case config.NodeGeo:
		if rt.geoBlocked(x, n) { // extensions.go
			return false
		}
		return rt.next(x, n, retryable)

	case config.NodeFirewall:
		return rt.firewall(x, n, retryable)

	case config.NodeClean:
		// Cleans what comes back through it: the site's rules, masking what leaks.
		m := config.Masking{}
		if c.Masking != nil {
			m = *c.Masking
		}
		origW := x.w
		sw := sanitizer.Wrap(origW, x.site.d.Sanitizer, m, x.rec.RayID)
		x.w = sw
		failed := rt.next(x, n, retryable)
		x.w = origW
		sw.Finish()
		if sw.Sanitized {
			x.rec.Sanitized, x.rec.RawResponse, x.rec.SanitizedResponse = true, clip(sw.Raw), clip(sw.Clean)
		}
		return failed

	case config.NodeLogin:
		if c.Auth != nil {
			if n.ips.Contains(x.rec.ClientIP) {
				return rt.next(x, n, retryable)
			}
			a := *c.Auth
			a.Enabled = true // the step is the switch
			if a.Kind == "" {
				a.Kind = "basic"
			}
			if res := auth.Check(x.r, a); !res.OK {
				x.rec.Blocked = "auth"
				if res.Challenge != "" {
					x.w.Header().Set("WWW-Authenticate", res.Challenge)
				}
				writeJSON(x.w, res.Status, map[string]string{"error": "unauthorized", "ray_id": x.rec.RayID})
				return false
			}
			return rt.next(x, n, retryable)
		}
		if !n.ips.Contains(x.rec.ClientIP) && !n.signedIn(x.r) {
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

	case config.NodeBan:
		return rt.banStep(x, n, retryable) // bans.go

	case config.NodeCORS:
		return rt.corsStep(x, n, retryable) // extras.go

	case config.NodeBodyLimit:
		return rt.bodyLimit(x, n, retryable)

	case config.NodeCompress:
		return rt.compress(x, n, retryable)

	case config.NodeAllow:
		return rt.allowStep(x, n, retryable) // more.go

	case config.NodeQuery:
		return rt.queryStep(x, n, retryable)

	case config.NodeQueue:
		return rt.queueStep(x, n, retryable) // more.go

	case config.NodeImages:
		return rt.imagesStep(x, n, retryable) // images.go

	case config.NodeTap:
		return rt.tapStep(x, n, retryable) // observe.go

	case config.NodeAlert:
		return rt.alertStep(x, n, retryable)

	case config.NodeBotCheck:
		return rt.botStep(x, n, retryable) // botcheck.go

	case config.NodeForwardAuth:
		return rt.forwardAuthStep(x, n, retryable) // identity.go

	case config.NodeClientCert:
		return rt.clientCertStep(x, n, retryable)

	case config.NodeSigned:
		return rt.signedStep(x, n, retryable) // signed.go

	case config.NodeWebhook:
		return rt.webhookStep(x, n, retryable)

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

// limitKey is who counts as one visitor for a rate limit: their address, or a header they send
// (an API key); without that header, their address.
func limitKey(x *exchange, c config.Node) string {
	if c.LimitKey == "api_key" || c.LimitKey == "header" {
		h := c.LimitHeader
		if h == "" {
			h = "X-API-Key"
		}
		if v := x.r.Header.Get(h); v != "" {
			return c.LimitKey + ":" + v
		}
	}
	return x.rec.ClientIP
}

// firewall inspects the request with the OWASP CRS. Watching mode records what it would have
// stopped; blocking mode stops it. Listed addresses pass unchecked.
func (rt *Router) firewall(x *exchange, n *node, retryable bool) bool {
	if n.fw == nil || n.ips.Contains(x.rec.ClientIP) {
		return rt.next(x, n, retryable)
	}
	r := x.r
	if x.body != nil {
		// The body was read to be kept; the firewall reads it again from here.
		r = x.r.Clone(x.r.Context())
		r.Body, r.ContentLength = io.NopCloser(bytes.NewReader(x.body)), int64(len(x.body))
	}
	res, err := waf.Inspect(n.fw, r, x.rec.ClientIP, x.rec.RayID)
	if len(res.Matches) > 0 {
		rt.hub.ObserveWAF(wafEvent(x.rec, x.site.d.ID, res))
	}
	if err != nil {
		writeJSON(x.w, http.StatusBadRequest, map[string]string{"error": "bad_request", "ray_id": x.rec.RayID})
		return false
	}
	if res.Blocked {
		x.rec.Blocked = "waf"
		writeJSON(x.w, res.Status, map[string]string{"error": "blocked", "ray_id": x.rec.RayID})
		return false
	}
	return rt.next(x, n, retryable)
}

// cacheStep keeps the answers that come back through it, for GET and HEAD from visitors who
// are not signed in: a fresh copy answers at once, and identical GETs that arrive together can
// wait for the first one (coalesce) so a burst costs the service one call.
func (rt *Router) cacheStep(x *exchange, n *node, retryable bool) bool {
	c := n.cfg
	if !cache.Eligible(x.r, c.CachePaths) {
		return rt.next(x, n, retryable)
	}
	siteID := x.site.d.ID
	key := cache.Key(siteID+"#"+c.ID, x.origin.Host, x.r)
	if e, ok := rt.cache.Get(key); ok {
		rt.replay(x, e, "HIT")
		return false
	}
	lead := false
	if x.r.Method == http.MethodGet && c.CacheCoalesce {
		l, wait := rt.cache.Join(key)
		if !l {
			if e := wait(x.r.Context().Done()); e != nil {
				rt.replay(x, e, "COALESCED")
				return false
			}
			// The first answer couldn't be shared (a cookie, no-store, too big): ask ourselves.
		}
		lead = l
	}
	limit := c.CacheMaxKB << 10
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
	// With an older answer at hand, a failure is held back so that answer can go out instead.
	var guard *staleGuard
	old, held := rt.cache.Stale(key)
	if held && x.r.Header.Get("Upgrade") == "" {
		guard = &staleGuard{ResponseWriter: capture, head: origW.Header().Clone()}
		x.w = guard
	}
	failed := rt.next(x, n, retryable)
	x.w = origW
	if guard != nil && guard.failed && !failed {
		rt.replay(x, old, "STALE")
		if lead {
			rt.cache.Finish(key, old)
		}
		return false
	}
	var e *cache.Entry
	if !failed {
		if e = capture.Entry(); e != nil {
			e.Stale = time.Duration(c.CacheStaleS) * time.Second
			rt.cache.Put(siteID, key, x.r.URL.RequestURI(), e, time.Duration(c.CacheTTLS)*time.Second)
		}
	}
	if lead {
		rt.cache.Finish(key, e)
	}
	return failed
}

// editWriter changes the answer's headers just before they go out: after the service has
// set its own, so a header it sends can be removed or replaced.
type editWriter struct {
	http.ResponseWriter
	set   map[string]string
	del   []string
	vary  string // added to Vary, when the answer depends on it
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
		if e.vary != "" {
			h.Add("Vary", e.vary)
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
