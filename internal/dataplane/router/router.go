package router

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	mrand "math/rand/v2"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ayana/internal/dataplane/cache"
	"ayana/internal/dataplane/edgeguard"
	"ayana/internal/dataplane/upstream"
	"ayana/internal/dataplane/waf"
	"ayana/internal/files"
	"ayana/internal/telemetry"
	"ayana/pkg/config"

	"github.com/corazawaf/coraza/v3"
)

const maxReplayBody = 1 << 20 // bodies up to 1 MiB can be retried and mirrored

// Router is the data plane's routing table. Swap replaces it with one pointer store, so a
// config change never reloads TLS, the WAF or open connections.
type Router struct {
	table atomic.Pointer[table]
	pool  *upstream.Pool
	hub   *telemetry.Hub

	loopToken string // secret to this process: marks requests it sends on (loop.go)

	mu       sync.Mutex
	limiters map[string]*limiterEntry // kept across swaps while the limit is unchanged
	waf      *waf.Engine              // compiled CRS, one per firewall setting, kept across swaps
	cache    *cache.Store             // GET answers for every site, one 64 MB budget
	wafErr   map[string]string        // site id → why its firewall could not be built
	bans     map[string]*banList      // "site/step" → who is banned there, kept across swaps (bans.go)

	stickyKey []byte // signs the cookies of a sticky split: made at start, known to no visitor (sticky.go)

	httpsPort atomic.Pointer[string]           // set when Ayana serves HTTPS itself; "" means 443
	trusted   atomic.Pointer[edgeguard.IPList] // proxies whose forwarding headers we believe
	misMu     sync.Mutex
	misrouted map[string]int64 // loopback hosts seen through a proxy: a tunnel rewriting Host

	files *files.Store // static-files steps serve from here (static.go)
	watch watchers     // what tap and alert steps remember (observe.go)

	ext extensions // GeoIP and developers' local tunnels: extensions.go
}

// SetTrusted sets the proxies (addresses or CIDRs) allowed to tell us the visitor's IP,
// scheme, host and country: cloudflared on this machine is loopback.
func (rt *Router) SetTrusted(entries []string) {
	l := edgeguard.ParseIPList(entries)
	rt.trusted.Store(&l)
}

// ServeHTTPS tells the router that Ayana terminates TLS on port (""=443), so plain-HTTP
// visits to sites with a certificate can be sent to HTTPS.
func (rt *Router) ServeHTTPS(port string) { rt.httpsPort.Store(&port) }

// Misrouted returns how often each loopback host arrived through a proxy with no site for it.
func (rt *Router) Misrouted() map[string]int64 {
	rt.misMu.Lock()
	defer rt.misMu.Unlock()
	out := make(map[string]int64, len(rt.misrouted))
	for k, v := range rt.misrouted {
		out[k] = v
	}
	return out
}

type limiterEntry struct {
	rps, burst int
	l          *edgeguard.Limiter
}

type table struct {
	hosts     map[string]*site // exact address, with or without :port
	wildcards map[string]*site // ".example.com" for *.example.com
	rest      *site            // takes every other host (config.AnyHost); nil without one
}

// lookup finds the site for a request host: exact (with port), exact without port, then
// the closest wildcard, and last the site for every other host.
func (t *table) lookup(host string) *site {
	if s := t.hosts[host]; s != nil {
		return s
	}
	bare := host
	if i := strings.LastIndexByte(host, ':'); i > 0 && !strings.HasSuffix(host, "]") {
		bare = host[:i]
		if s := t.hosts[bare]; s != nil {
			return s
		}
	}
	for i := strings.IndexByte(bare, '.'); i >= 0; {
		if s := t.wildcards[bare[i:]]; s != nil {
			return s
		}
		next := strings.IndexByte(bare[i+1:], '.')
		if next < 0 {
			break
		}
		i += next + 1
	}
	return t.rest
}

type site struct {
	d    config.Domain
	root *node // where requests start: the first step in front of the router, or the router
	// unplugged: the site's cable into its first step in front was removed (502 for all)
	unplugged bool
	https     bool // it has HTTPS: its HTTPS step is on (config.Domain.HTTPS)
}

type node struct {
	cfg  config.Node
	out  []*link
	key  string // upstream pool key
	name string // what the Requests tab shows as "served by"

	// compiled once per swap for the steps that need them (steps.go)
	ips     edgeguard.IPList // match on ip, maintenance allow list
	paths   []string         // match on path
	methods map[string]bool  // match on method
	codes   map[string]bool  // match on country
	loc     *time.Location   // match on schedule
	from    int              // schedule window, minutes after midnight
	to      int              //
	days    map[time.Weekday]bool
	limiter *edgeguard.Limiter // limit
	fw      coraza.WAF         // firewall: nil when it could not be built (FirewallErrors says why)
	rr      atomic.Uint64      // balance: round robin
	active  atomic.Int64       // waiting room: visitors inside now
	slots   chan struct{}      // queue: one place per request let through at once
	times   []*node            // switch: its scheduled exits, each a window (key is the cable)
	roots   *x509.CertPool     // client certificates: the CA a caller's must come from
	loginMu sync.Mutex         // login: pairs that passed lately
	logins  map[string]time.Time
	rules   []bodyRule        // body rewrite (body.go)
	types   []string          //
	maxBody int               //
	origins map[string]bool   // match on origin: the kinds it takes (steps.go)
	tunnels *edgeguard.IPList // match on origin: where a tunnel must connect from, when that is set
	bans    *banList          // ban: who is kept off (bans.go)
	cors    *corsRules        // cors (extras.go)

	rows       []*rule // condition: its rules, in order
	exitOf     *node   // the last step of a condition's rule: the condition, …
	exitBranch string  // … and the rule whose cable comes next
}

// rule is one row of a condition, compiled: its match steps and the first of its steps.
type rule struct {
	cfg   config.Rule
	match []*node
	first *node
}

type link struct {
	id     string
	to     *node
	weight int
	branch string // config.BranchElse / BranchCopy, or "" (steps.go: branches)
}

func New(pool *upstream.Pool, hub *telemetry.Hub) *Router {
	r := &Router{pool: pool, hub: hub, limiters: map[string]*limiterEntry{}, misrouted: map[string]int64{}, waf: waf.NewEngine(), wafErr: map[string]string{}, cache: cache.New(64 << 20), loopToken: newLoopToken(), stickyKey: newStickyKey()}
	r.table.Store(&table{hosts: map[string]*site{}, wildcards: map[string]*site{}})
	r.SetTrusted([]string{"127.0.0.0/8", "::1"})
	return r
}

// UpstreamKey is how an upstream node finds its live target in the pool.
func UpstreamKey(n config.Node) string {
	if n.ServiceID != "" {
		return n.ServiceID
	}
	return "addr:" + n.Address
}

// Swap compiles domains into a new table, syncs the upstream pool and switches over.
// In-flight requests finish on the targets they started on (connection draining).
func (rt *Router) Swap(domains []config.Domain, services []config.Service) {
	svc := map[string]config.Service{}
	for _, s := range services {
		svc[s.ID] = s
	}
	t := &table{hosts: map[string]*site{}, wildcards: map[string]*site{}}
	specs := map[string]upstream.Spec{}
	drain := 30 * time.Second
	wafKeys := map[string]bool{}
	wafErr := map[string]string{}
	cached := map[string]bool{}
	usedBans := map[string]bool{}

	for _, d := range domains {
		// A site stored before its checks and HTTPS became steps gets them now, as on save.
		d.Routes.Nodes = append([]config.Node(nil), d.Routes.Nodes...)
		d.Routes.Edges = append([]config.Edge(nil), d.Routes.Edges...)
		d.AsSteps()
		s := &site{d: d, https: d.HTTPS(), unplugged: d.Routes.Unplugged && (len(d.Routes.Front()) > 0 || d.Routes.Entry != "")}
		s.root = compile(d.Routes, svc, specs, prep{
			limiter: func(nodeID string, rps, burst int) *edgeguard.Limiter {
				return rt.limiterFor(d.ID+"/"+nodeID, rps, burst)
			},
			// Who is banned stays when the routes change, as long as the step is there.
			bans: func(nodeID string) *banList {
				usedBans[d.ID+"/"+nodeID] = true
				return rt.banListFor(d.ID + "/" + nodeID)
			},
			// The CRS is compiled once per setting and reused: changing routes never rebuilds it.
			firewall: func(w config.WAF) coraza.WAF {
				fw, err := rt.waf.For(w)
				if err != nil {
					wafErr[d.ID] = err.Error()
					return nil
				}
				wafKeys[waf.Key(w)] = true
				return fw
			},
		})
		config.EachNode(d.Routes.Nodes, func(n *config.Node) {
			if n.Kind == config.NodeCache {
				cached[d.ID] = true // a cache step keeps its answers under the site
			}
		})
		for _, n := range d.Routes.Nodes {
			if n.Drain > 0 && time.Duration(n.Drain)*time.Second > drain {
				drain = time.Duration(n.Drain) * time.Second
			}
		}
		if d.CatchAll() {
			// With its cable removed it takes nothing: those hosts are unknown again.
			if !s.unplugged {
				t.rest = s
			}
			continue
		}
		for _, h := range append([]string{d.Host}, d.Aliases...) {
			h = strings.ToLower(h)
			if strings.HasPrefix(h, "*.") {
				t.wildcards[h[1:]] = s
			} else {
				t.hosts[h] = s
			}
		}
	}

	list := make([]upstream.Spec, 0, len(specs))
	for _, s := range specs {
		list = append(list, s)
	}
	rt.pool.Sync(list, drain)
	rt.table.Store(t)
	rt.waf.Keep(wafKeys)
	rt.cache.Keep(cached) // a site with its cache switched off (or removed) frees its answers
	rt.keepBans(usedBans)
	rt.mu.Lock()
	rt.wafErr = wafErr
	rt.mu.Unlock()
}

// FirewallErrors says which sites asked for a firewall that could not be built, and why.
func (rt *Router) FirewallErrors() map[string]string {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	out := make(map[string]string, len(rt.wafErr))
	for k, v := range rt.wafErr {
		out[k] = v
	}
	return out
}

func (rt *Router) limiterFor(id string, rps, burst int) *edgeguard.Limiter {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if e, ok := rt.limiters[id]; ok && e.rps == rps && e.burst == burst {
		return e.l
	}
	e := &limiterEntry{rps: rps, burst: burst, l: edgeguard.NewLimiter(rps, burst)}
	rt.limiters[id] = e
	return e.l
}

// rulesOf compiles a condition's rules: each rule's match steps, and its steps as a line in
// which each passes the request to the next and the last sends it down the rule's cable.
func rulesOf(owner *node, p prep) []*rule {
	var out []*rule
	for _, rc := range owner.cfg.Rules {
		r := &rule{cfg: rc}
		for _, m := range rc.Match {
			n := &node{cfg: m}
			prepare(n, p)
			r.match = append(r.match, n)
		}
		var prev *node
		for i, c := range rc.Steps {
			n := &node{cfg: c}
			prepare(n, p)
			if prev == nil {
				r.first = n
			} else {
				prev.out = []*link{{id: owner.cfg.ID + "/" + rc.ID + "/" + strconv.Itoa(i), to: n}}
			}
			prev = n
		}
		if prev != nil {
			prev.exitOf, prev.exitBranch = owner, rc.ID
		}
		out = append(out, r)
	}
	return out
}

// prep builds what steps share across swaps: rate limiters and compiled firewalls.
type prep struct {
	limiter  func(nodeID string, rps, burst int) *edgeguard.Limiter
	firewall func(config.WAF) coraza.WAF
	bans     func(nodeID string) *banList
}

func compile(g config.RouteGraph, svc map[string]config.Service, specs map[string]upstream.Spec, p prep) *node {
	nodes := map[string]*node{}
	var root *node
	for _, c := range g.Nodes {
		n := &node{cfg: c}
		prepare(n, p) // steps.go
		if c.Kind == config.NodeCondition {
			n.rows = rulesOf(n, p)
		}
		if c.Kind == config.NodeUpstream {
			n.key = UpstreamKey(c)
			if s, ok := svc[c.ServiceID]; ok {
				n.name = s.Name
				if u, err := url.Parse(s.URL); err == nil {
					specs[n.key] = upstream.Spec{
						Key: n.key, Name: s.Name, URL: u, HealthPath: s.HealthPath, HealthTCP: s.HealthTCP,
						Interval: time.Duration(s.IntervalS) * time.Second, Timeout: time.Duration(s.TimeoutS) * time.Second,
						SkipTLSVerify: s.SkipTLSVerify, HostHeader: s.HostHeader,
					}
				}
			} else if u, err := url.Parse(c.Address); err == nil && c.Address != "" {
				n.name = u.Host
				specs[n.key] = upstream.Spec{Key: n.key, Name: u.Host, URL: u, HealthPath: "/", Interval: 10 * time.Second, Timeout: 3 * time.Second}
			}
		}
		nodes[c.ID] = n
		if c.Kind == config.NodeRouter {
			root = n
		}
	}
	for _, e := range g.Edges {
		from, to := nodes[e.From], nodes[e.To]
		if from == nil || to == nil {
			continue
		}
		w := 0
		if e.Weight != nil {
			w = *e.Weight
		}
		from.out = append(from.out, &link{id: e.ID, to: to, weight: w, branch: e.Branch})
	}
	// The site's cable moved to another step or end: requests start there.
	if n := nodes[g.Entry]; g.Entry != "" && n != nil {
		return n
	}
	// Steps in front of the router come first: every request passes them.
	if front := g.Front(); len(front) > 0 && nodes[front[0]] != nil {
		return nodes[front[0]]
	}
	return root
}

/* ---------------- Serving ---------------- */

type exchange struct {
	w      http.ResponseWriter // the error cleaner, wrapped by steps that edit the answer
	r      *http.Request
	body   []byte // nil when the body is streamed (too big to replay)
	rec    *telemetry.Record
	site   *site
	start  time.Time
	origin edgeguard.Origin
	asn    string  // the visitor's network, when the GeoIP data has one
	hops   int     // passes through this edge before this one (loop.go)
	watch  []*node // ban steps this request passed that count refused answers (bans.go)
}

func newRay() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if rt.serveTunnelConnect(w, r) { // ayana-cli link, on the visitor port
		return
	}
	start := time.Now()
	ray := newRay()
	w.Header().Set("Ayana-Ray", ray)
	dropOwnHeaders(r.Header) // what a ban step tells a service is never taken from a visitor

	// Behind cloudflared the connection comes from 127.0.0.1 over plain HTTP; the visitor
	// is in CF-Connecting-IP and used HTTPS. Read that only from trusted proxies.
	o := edgeguard.Resolve(r, *rt.trusted.Load())
	host := o.Host

	rec := &telemetry.Record{
		RayID: ray, Time: start, Host: host, Method: r.Method, Path: r.URL.RequestURI(),
		ClientIP: o.ClientIP, Country: o.Country, Scheme: o.Scheme, ViaProxy: o.ViaProxy, CFRay: o.CFRay,
		RequestHeaders: pickHeaders(r.Header),
	}
	// Come round to this edge once too often: a site points back at it (loop.go).
	hops := rt.hopsSeen(r.Header)
	if hops >= MaxHops {
		rt.looped(w, ray)
		rec.Blocked, rec.Status, rec.LatencyMs = "loop", http.StatusLoopDetected, ms(start)
		rt.hub.Observe(*rec)
		return
	}
	s := rt.table.Load().lookup(host)
	// A loopback name through a proxy is a tunnel rewriting Host, also when "Other sites"
	// answers it: the site meant never sees its visitors.
	if (s == nil || s.d.CatchAll()) && o.ViaProxy && edgeguard.IsLoopbackHost(host) {
		rt.misMu.Lock()
		rt.misrouted[host]++
		rt.misMu.Unlock()
	}
	if s == nil {
		unknownHost(w, host, ray)
		rec.Status, rec.LatencyMs = http.StatusMisdirectedRequest, ms(start)
		rt.hub.Observe(*rec)
		return
	}
	rec.DomainID = s.d.ID

	// HTTPS is known only when the visitor reached a TLS hop: Ayana's own (Caddy) or a tunnel.
	if tls := s.d.Pipeline.TLS; s.https && o.Scheme == "http" && tls.ForceHTTPS {
		target := ""
		switch {
		case o.ViaProxy && s.d.Access == "tunnel":
			target = "https://" + host
		case !o.ViaProxy && s.d.Access == "direct" && s.d.CertMode() != "none" && rt.httpsPort.Load() != nil &&
			!strings.HasPrefix(r.URL.Path, "/.well-known/acme-challenge/"):
			target = "https://" + hostOnly(host)
			if p := *rt.httpsPort.Load(); p != "" {
				target += ":" + p
			}
		}
		if target != "" {
			rec.Status, rec.LatencyMs = http.StatusPermanentRedirect, ms(start)
			http.Redirect(w, r, target+r.URL.RequestURI(), http.StatusPermanentRedirect)
			rt.hub.Observe(*rec)
			return
		}
	}
	if s.https && o.Scheme == "https" {
		if s.d.Pipeline.TLS.HSTS {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000")
		}
		// Ayana's HTTPS port speaks HTTP/3 for every site and says so in Alt-Svc; a site with
		// it off tells the browser to forget that. Behind a tunnel it is the tunnel's to say.
		if !s.d.Pipeline.TLS.HTTP3 && !o.ViaProxy {
			w.Header().Set("Alt-Svc", "clear")
		}
	}

	// Everything else (a rate limit, countries, the firewall, a login, a cache, cleaning errors)
	// is a step on the routes now, where the site puts it (steps.go). sw only tells the status.
	sw := &statusWriter{ResponseWriter: w}
	x := &exchange{w: sw, r: r, rec: rec, site: s, start: start, origin: o, hops: hops}
	defer func() {
		rec.Status, rec.LatencyMs = sw.Status(), ms(start)
		rt.settle(x, rec.Status)
		rt.hub.Observe(*rec)
	}()
	rt.locate(x) // the visitor's country and network, for matches and country steps

	// Keep small bodies so a failed attempt can be retried and mirrors get a copy.
	if r.Body != nil && r.Body != http.NoBody && r.ContentLength >= 0 && r.ContentLength <= maxReplayBody {
		b, err := io.ReadAll(io.LimitReader(r.Body, maxReplayBody+1))
		r.Body.Close()
		if err != nil {
			writeJSON(sw, http.StatusBadRequest, map[string]string{"error": "bad_body", "ray_id": ray})
			return
		}
		x.body = b
	}

	// The site's cable into its first step in front was removed: nothing goes in.
	if s.unplugged {
		rt.fail(x, http.StatusBadGateway, "site_not_connected")
		return
	}
	// A site with no routes yet shows its placeholder; the site's cable straight to an end (a
	// service, a redirect…) is a route of its own.
	if s.root == nil || len(s.root.out) == 0 && !isEnd(s.root.cfg.Kind) {
		rt.placeholder(x)
		return
	}
	rt.walk(x, s.root, false)
}

// walk follows the routing tree from n. retryable means a 502/503 from here may be retried
// on a sibling, so its response must not reach the client yet.
func (rt *Router) walk(x *exchange, n *node, retryable bool) (failed bool) {
	// A step switched off: passed by as if it weren't there, or the end of the road.
	if st := n.cfg.State; st != config.StateOn && n.cfg.Kind != config.NodeRouter {
		if st == config.StatePass && !isEnd(n.cfg.Kind) {
			return rt.passBy(x, n, retryable) // steps.go
		}
		return rt.switchedOff(x, n, retryable)
	}
	switch n.cfg.Kind {
	case config.NodeRouter:
		start := time.Now()
		var mains []*link
		for _, l := range n.out {
			switch l.to.cfg.Kind {
			case config.NodeMatch:
				if l.to.cfg.State == config.StatePass {
					continue // off: nothing matches it
				}
				if rt.matches(x, l.to, start) {
					x.rec.Edges = append(x.rec.Edges, l.id)
					if l.to.cfg.State == config.StateBlock {
						return rt.switchedOff(x, l.to, false)
					}
					// Off the router, a match has one cable: where matching requests go.
					m := branchOf(l.to, "")
					if m == nil {
						rt.fail(x, http.StatusBadGateway, "no_route")
						return true
					}
					x.rec.Edges = append(x.rec.Edges, m.id)
					return rt.walk(x, m.to, false)
				}
			case config.NodeMirror:
				// Off the router, a copy's one cable is where the copy goes. Off: no copies.
				if l.to.cfg.State != config.StateOn {
					continue
				}
				x.rec.Edges = append(x.rec.Edges, l.id)
				if c := branchOf(l.to, config.BranchCopy); c != nil {
					rt.mirror(x, l.to, c)
				} else if len(l.to.out) > 0 {
					rt.mirror(x, l.to, l.to.out[0])
				}
			default:
				mains = append(mains, l)
			}
		}
		if len(mains) == 0 {
			rt.placeholder(x)
			return false
		}
		l := mains[mrand.IntN(len(mains))]
		x.rec.Edges = append(x.rec.Edges, l.id)
		return rt.walk(x, l.to, false)

	case config.NodeSplitter:
		return rt.split(x, n, retryable)

	case config.NodeSwitch:
		return rt.follow(x, activeOf(n, time.Now()), retryable) // steps.go

	case config.NodeMatch:
		// In the middle of a route: matching requests take the plain cable, the rest "else".
		return rt.matchStep(x, n, retryable) // steps.go

	case config.NodeMirror:
		// In the middle of a route: a copy goes down the "copy" cable, the request goes on.
		return rt.mirrorStep(x, n, retryable) // steps.go

	case config.NodeCondition:
		return rt.condition(x, n, retryable) // steps.go

	case config.NodePort, config.NodeHTTPS:
		// A port is the way into or out of a group block on the map; HTTPS happened before
		// the request was read. Nothing to do.
		return rt.next(x, n, retryable)

	case config.NodeChaos:
		if d := time.Duration(n.cfg.LatencyMs) * time.Millisecond; d > 0 {
			select {
			case <-time.After(d):
			case <-x.r.Context().Done():
				return true
			}
		}
		if n.cfg.ErrorRatePct > 0 && mrand.IntN(100) < n.cfg.ErrorRatePct {
			status := n.cfg.ErrorStatus
			if status == 0 {
				status = http.StatusServiceUnavailable
			}
			// Under a retry or failover, a 502/503/504 fault is held back like a real one.
			if !retryable || status != http.StatusBadGateway && status != http.StatusServiceUnavailable && status != http.StatusGatewayTimeout {
				rt.fail(x, status, "injected_fault")
			}
			return true
		}
		if len(n.out) == 0 {
			rt.fail(x, http.StatusBadGateway, "no_route")
			return true
		}
		x.rec.Edges = append(x.rec.Edges, n.out[0].id)
		return rt.walk(x, n.out[0].to, retryable)

	case config.NodeStatic:
		return rt.static(x, n) // static.go

	case config.NodeMock:
		ct := n.cfg.MockType
		if ct == "" {
			ct = "application/json"
		}
		x.w.Header().Set("Content-Type", ct)
		x.rec.Upstream = "mock"
		status := n.cfg.MockStatus
		if status == 0 {
			status = http.StatusOK
		}
		x.w.WriteHeader(status)
		_, _ = io.WriteString(x.w, n.cfg.MockBody)
		return false

	case config.NodeRedirect:
		target := n.cfg.RedirectURL
		if n.cfg.KeepPath {
			target = strings.TrimRight(target, "/") + x.r.URL.RequestURI()
		}
		code := n.cfg.RedirectCode
		if code == 0 {
			code = http.StatusMovedPermanently
		}
		x.rec.Upstream = "redirect"
		http.Redirect(x.w, x.r, target, code)
		return false

	case config.NodeTunnel:
		return rt.toTunnel(x, n.cfg.TunnelID, retryable) // a developer's machine: extensions.go

	case config.NodeUpstream:
		return rt.proxy(x, n, retryable)

	case config.NodeRewrite, config.NodeHeaders, config.NodeBodyRewrite, config.NodeFailover, config.NodeBalance, config.NodeRetry,
		config.NodeLimit, config.NodeLogin, config.NodeCache, config.NodeMaintenance, config.NodeWaitroom,
		config.NodeFirewall, config.NodeGeo, config.NodeClean,
		config.NodeBan, config.NodeCORS, config.NodeBodyLimit, config.NodeCompress,
		config.NodeAllow, config.NodeQuery, config.NodeSigned, config.NodeWebhook, config.NodeQueue,
		config.NodeForwardAuth, config.NodeClientCert, config.NodeTap, config.NodeAlert, config.NodeBotCheck, config.NodeImages:
		return rt.step(x, n, retryable) // steps.go
	}
	rt.fail(x, http.StatusBadGateway, "no_route")
	return true
}

// split picks a branch by weight among available targets; on a retryable failure it tries
// the next branch once (passive retry).
func (rt *Router) split(x *exchange, n *node, retryable bool) bool {
	if n.cfg.Canary != "" {
		return rt.canary(x, n, retryable) // canary.go
	}
	now := time.Now()
	var cands []*link
	total := 0
	for _, l := range n.out {
		if l.weight <= 0 || !rt.reachable(l.to, now) {
			continue
		}
		cands = append(cands, l)
		total += l.weight
	}
	if len(cands) == 0 {
		if !retryable {
			rt.fail(x, http.StatusServiceUnavailable, "no_healthy_upstream")
		}
		return true
	}
	first := 0
	if n.cfg.StickyBy != "" {
		// The same visitor, the same cable; the cookie that says so is signed (sticky.go).
		chosen := rt.stickyPick(x, n, cands, total)
		for i, l := range cands {
			if l == chosen {
				first = i
			}
		}
	} else {
		pick := mrand.IntN(total)
		for i, l := range cands {
			if pick < l.weight {
				first = i
				break
			}
			pick -= l.weight
		}
	}
	order := append([]*link{cands[first]}, append(append([]*link{}, cands[:first]...), cands[first+1:]...)...)
	return rt.tryInOrder(x, order, 2, retryable)
}

// tryInOrder sends the request down each cable in turn until one answers, at most tries of
// them. Every try but the last holds back a 502/503/504, so the next can take over. With
// retryable, even the last may fail quietly: a step further up still has another try.
func (rt *Router) tryInOrder(x *exchange, order []*link, tries int, retryable bool) bool {
	if !x.replayable() {
		tries = 1
	}
	order = order[:min(tries, len(order))]
	for i, l := range order {
		last := i == len(order)-1
		x.rec.Edges = append(x.rec.Edges, l.id)
		if failed := rt.walk(x, l.to, !last || retryable); !failed || last {
			return failed
		}
	}
	return true
}

// replayable: the body was kept (or there is none), so the request can be sent again.
func (x *exchange) replayable() bool {
	return x.body != nil || x.r.Body == nil || x.r.Body == http.NoBody
}

// reachable reports whether traffic sent to n would find an available target.
func (rt *Router) reachable(n *node, now time.Time) bool {
	if n.cfg.State == config.StateBlock || isEnd(n.cfg.Kind) && n.cfg.State != config.StateOn {
		return false // switched off: a split or a balancer sends to the others
	}
	if n.cfg.Kind != config.NodeUpstream {
		return true
	}
	t := rt.pool.Get(n.key)
	return t != nil && t.Available(now)
}

func (rt *Router) proxy(x *exchange, n *node, retryable bool) bool {
	t := rt.pool.Get(n.key)
	now := time.Now()
	if t == nil || !t.Available(now) {
		if !retryable {
			rt.fail(x, http.StatusServiceUnavailable, "upstream_unavailable")
		}
		return true
	}
	x.rec.Upstream = n.name
	x.rec.Service = n.key
	t.Begin()
	defer t.End()

	hw := &holdWriter{ResponseWriter: x.w, hold: retryable}
	out := x.r.Clone(x.r.Context())
	if x.body != nil {
		out.Body = io.NopCloser(bytes.NewReader(x.body))
		out.ContentLength = int64(len(x.body))
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(t.Spec.URL)
			// Services see the visitor, the scheme they used and the public host, never the
			// tunnel's 127.0.0.1.
			o := x.origin
			pr.Out.Header.Set("X-Forwarded-For", o.ClientIP)
			pr.Out.Header.Set("X-Real-IP", o.ClientIP)
			pr.Out.Header.Set("X-Forwarded-Proto", o.Scheme)
			pr.Out.Header.Set("X-Forwarded-Host", o.Host)
			pr.Out.Host = pr.In.Host
			if t.Spec.HostHeader != "" {
				pr.Out.Host = t.Spec.HostHeader
			}
			pr.Out.Header.Set("Ayana-Ray", x.rec.RayID)
			rt.markHop(pr.Out.Header, x.hops)
		},
		Transport:     t.Transport,
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			status := http.StatusBadGateway
			if errorsIsTimeout(err) {
				status = http.StatusGatewayTimeout
			}
			writeJSON(w, status, map[string]string{"error": "upstream_unreachable", "ray_id": x.rec.RayID})
		},
	}
	rp.ServeHTTP(hw, out)

	failed := hw.status >= 500 || hw.status == 0
	threshold, cooldown := 0, 15*time.Second
	if b := n.cfg.Breaker; b != nil {
		threshold, cooldown = b.ErrorThresholdPct, time.Duration(b.CooldownSec)*time.Second
	}
	t.Report(time.Now(), failed, threshold, cooldown)
	return hw.swallowed
}

func errorsIsTimeout(err error) bool {
	type timeout interface{ Timeout() bool }
	te, ok := err.(timeout)
	return ok && te.Timeout() || errors.Is(err, context.DeadlineExceeded)
}

// mirror sends a copy down the cable to, in the background; its answer is read and thrown away.
func (rt *Router) mirror(x *exchange, m *node, to *link) {
	if to == nil || x.body == nil && x.r.Body != nil && x.r.Body != http.NoBody {
		return
	}
	if rate := m.cfg.SampleRatePct; rate < 100 && mrand.IntN(100) >= rate {
		return
	}
	dst := to.to
	if dst.cfg.State != config.StateOn {
		return // where the copy goes is switched off
	}
	if dst.cfg.Kind == config.NodeTunnel {
		rt.mirrorToTunnel(x, dst.cfg.TunnelID)
		return
	}
	if dst.cfg.Kind != config.NodeUpstream {
		return // validation only lets a copy go to a service, an address or a tunnel
	}
	t := rt.pool.Get(dst.key)
	if t == nil || !t.Available(time.Now()) {
		return
	}
	req := x.r.Clone(context.Background())
	u := *t.Spec.URL
	u.Path = singleJoin(u.Path, x.r.URL.Path)
	u.RawQuery = x.r.URL.RawQuery
	req.URL, req.RequestURI, req.Host = &u, "", x.r.Host
	if x.body != nil {
		req.Body, req.ContentLength = io.NopCloser(bytes.NewReader(x.body)), int64(len(x.body))
	}
	req.Header.Set("Ayana-Mirror", "1")
	rt.markHop(req.Header, x.hops)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		resp, err := t.Transport.RoundTrip(req.WithContext(ctx))
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
		}
	}()
}

func singleJoin(a, b string) string {
	return strings.TrimRight(a, "/") + "/" + strings.TrimLeft(b, "/")
}

// unknownHost is the answer for a host no site takes.
func unknownHost(w http.ResponseWriter, host, ray string) {
	writeJSON(w, http.StatusMisdirectedRequest, map[string]string{"error": "unknown_host", "host": host, "ray_id": ray})
}

func (rt *Router) placeholder(x *exchange) {
	// "Other sites" with no way on for this request is no site at all: the host stays unknown,
	// rather than a page saying some stranger's domain is being set up.
	if x.site.d.CatchAll() {
		unknownHost(x.w, x.origin.Host, x.rec.RayID)
		return
	}
	ph := x.site.d.Placeholder
	x.rec.Upstream = "placeholder"
	switch ph.Kind {
	case "redirect":
		http.Redirect(x.w, x.r, ph.URL, http.StatusFound)
	case "404":
		x.w.Header().Set("Content-Type", "text/html; charset=utf-8")
		x.w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(x.w, page("Not found", "There is nothing here yet."))
	default:
		x.w.Header().Set("Content-Type", "text/html; charset=utf-8")
		x.w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(x.w, page("Coming soon", x.site.d.Host+" is being set up. Check back shortly."))
	}
}

func page(title, text string) string {
	return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>` + title +
		`</title><body style="font:16px system-ui;display:grid;place-items:center;min-height:90vh;margin:0;color:#111"><div><h1 style="font-weight:500">` +
		title + `</h1><p style="color:#6a6a6a">` + text + `</p></div>`
}

// replay answers from the cache: the stored headers and body, marked HIT or COALESCED.
func (rt *Router) replay(x *exchange, e *cache.Entry, how string) {
	h := x.w.Header()
	for k, v := range e.Header {
		h[k] = append([]string(nil), v...)
	}
	h.Set("Ayana-Cache", how)
	h.Set("Age", strconv.Itoa(int(time.Since(e.Stored).Seconds())))
	x.rec.Cache, x.rec.Upstream = how, "cache"
	rt.cache.Count(x.site.d.ID, how)
	x.w.WriteHeader(e.Status)
	if x.r.Method != http.MethodHead {
		_, _ = x.w.Write(e.Body)
	}
}

// Cache returns one site's cache size and counters.
func (rt *Router) Cache(siteID string) cache.Stats { return rt.cache.SiteStats(siteID) }

// PurgeCache drops a site's cached answers whose path starts with prefix.
func (rt *Router) PurgeCache(siteID, prefix string) int { return rt.cache.Purge(siteID, prefix) }

// wafEvent turns a firewall result into the event the Security tab lists.
func wafEvent(rec *telemetry.Record, siteID string, res waf.Result) telemetry.WAFEvent {
	m := res.Matches[0]
	action := "logged"
	if res.Blocked {
		action = "blocked"
	}
	ids := make([]string, len(res.Matches))
	for i, x := range res.Matches {
		ids[i] = strconv.Itoa(x.RuleID)
	}
	path := rec.Path
	if i := strings.IndexByte(path, '?'); i >= 0 {
		path = path[:i]
	}
	return telemetry.WAFEvent{
		ID: rec.RayID, RayID: rec.RayID, Time: rec.Time, DomainID: siteID, Host: rec.Host, Method: rec.Method, Path: path,
		RuleID: strconv.Itoa(m.RuleID), RuleMsg: m.Message, Category: m.Category, Severity: m.Severity, Action: action,
		ClientIP: rec.ClientIP, Country: rec.Country, Variable: m.Variable, Payload: m.Payload,
		Match: telemetry.Span{Start: m.Start, End: m.End}, Rules: ids,
	}
}

func (rt *Router) fail(x *exchange, status int, code string) {
	writeJSON(x.w, status, map[string]string{"error": code, "ray_id": x.rec.RayID})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// hostOnly drops the port: "shop.example.com:8080" → "shop.example.com", "[::1]:80" → "[::1]".
func hostOnly(h string) string {
	if strings.HasSuffix(h, "]") {
		return h
	}
	if i := strings.LastIndexByte(h, ':'); i > 0 && !strings.Contains(h[:i], ":") {
		return h[:i]
	}
	if i := strings.LastIndex(h, "]:"); i > 0 {
		return h[:i+1]
	}
	return h
}

func ms(since time.Time) float64 { return float64(time.Since(since).Microseconds()) / 1000 }

func clip(s string) string {
	if len(s) > 16<<10 {
		return s[:16<<10] + "…"
	}
	return s
}

func pickHeaders(h http.Header) map[string]string {
	out := map[string]string{}
	for _, k := range []string{"User-Agent", "Content-Type", "Accept", "Referer", "X-Dev-Route", "Authorization"} {
		if v := h.Get(k); v != "" {
			if k == "Authorization" {
				v = strings.SplitN(v, " ", 2)[0] + " ••••••"
			}
			out[strings.ToLower(k)] = v
		}
	}
	return out
}

// statusWriter remembers the status the visitor got.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (s *statusWriter) Status() int {
	if s.status == 0 {
		return http.StatusOK
	}
	return s.status
}

func (s *statusWriter) WriteHeader(code int) {
	if s.status == 0 && code >= 200 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusWriter) Write(p []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(p)
}

func (s *statusWriter) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// holdWriter keeps a 5xx answer from reaching the client while a retry is still possible.
// While holding it collects headers on its own, so a discarded attempt leaves none behind.
type holdWriter struct {
	http.ResponseWriter
	hold      bool
	hdr       http.Header
	status    int
	swallowed bool
}

func (h *holdWriter) Header() http.Header {
	if !h.hold {
		return h.ResponseWriter.Header()
	}
	if h.hdr == nil {
		h.hdr = http.Header{}
	}
	return h.hdr
}

func (h *holdWriter) WriteHeader(code int) {
	if h.status != 0 {
		return
	}
	h.status = code
	if h.hold && (code == http.StatusBadGateway || code == http.StatusServiceUnavailable || code == http.StatusGatewayTimeout) {
		h.swallowed = true
		return
	}
	if h.hold {
		dst := h.ResponseWriter.Header()
		for k, v := range h.hdr {
			dst[k] = v
		}
	}
	h.ResponseWriter.WriteHeader(code)
}

func (h *holdWriter) Write(p []byte) (int, error) {
	if h.status == 0 {
		h.WriteHeader(http.StatusOK)
	}
	if h.swallowed {
		return len(p), nil
	}
	return h.ResponseWriter.Write(p)
}

func (h *holdWriter) Flush() {
	if h.swallowed {
		return
	}
	if f, ok := h.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (h *holdWriter) Unwrap() http.ResponseWriter { return h.ResponseWriter }
