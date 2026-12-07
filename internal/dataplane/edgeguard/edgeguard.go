package edgeguard

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Limiter is a token bucket per key (client IP, API key or a header value).
type Limiter struct {
	mu      sync.Mutex
	rate    float64
	burst   float64
	buckets map[string]*bucket
	swept   time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func NewLimiter(rps, burst int) *Limiter {
	if burst < rps {
		burst = rps
	}
	return &Limiter{rate: float64(rps), burst: float64(burst), buckets: map[string]*bucket{}}
}

// Allow takes one token for key, refilling at the configured rate.
func (l *Limiter) Allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.swept) > time.Minute {
		for k, b := range l.buckets {
			if now.Sub(b.last) > 5*time.Minute {
				delete(l.buckets, k)
			}
		}
		l.swept = now
	}
	b, ok := l.buckets[key]
	if !ok {
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	b.tokens += now.Sub(b.last).Seconds() * l.rate
	if b.tokens > l.burst {
		b.tokens = l.burst
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// ClientIP is the address that connected to the edge.
func ClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// Origin is what the edge knows about who is really asking, after looking through a
// trusted proxy (cloudflared, a load balancer) in front of it.
type Origin struct {
	ClientIP string // the visitor, not the tunnel
	Scheme   string // what the visitor used: https behind Cloudflare even though the hop is http
	Host     string // the public host name, port kept when the visitor sent one
	Country  string // CF-IPCountry, when a trusted Cloudflare hop gives it
	CFRay    string // Cloudflare's request id, to match logs across both
	ViaProxy bool   // the connection came from a trusted proxy
	Peer     string // the address that connected, whoever it says the visitor is
}

// Kind says where the request came from: "tunnel" (a trusted tunnel or proxy told us who the
// visitor is), "local" (this machine, directly), "lan" (a private network, directly) or
// "internet" (directly).
func (o Origin) Kind() string {
	if o.ViaProxy {
		return "tunnel"
	}
	ip := net.ParseIP(o.Peer)
	switch {
	case ip == nil:
		return "internet"
	case ip.IsLoopback():
		return "local"
	case ip.IsPrivate() || ip.IsLinkLocalUnicast():
		return "lan"
	}
	return "internet"
}

// Resolve reads the forwarding headers only when the connection comes from a trusted
// proxy. From anywhere else they are ignored, so a visitor can't fake their IP or country.
func Resolve(r *http.Request, trusted IPList) Origin {
	peer := ClientIP(r)
	o := Origin{ClientIP: peer, Peer: peer, Scheme: "http", Host: strings.ToLower(r.Host)}
	if r.TLS != nil {
		o.Scheme = "https"
	}
	if !trusted.Contains(peer) {
		return o
	}
	// A trusted peer is a proxy only when it says it forwarded something; a local client
	// (curl on the same machine, a health check) talking directly is just a visitor.
	for _, h := range []string{"CF-Connecting-IP", "X-Forwarded-For", "X-Real-IP", "X-Forwarded-Proto", "X-Forwarded-Host", "CF-Ray", "CF-Visitor"} {
		if r.Header.Get(h) != "" {
			o.ViaProxy = true
			break
		}
	}
	switch {
	case validIP(r.Header.Get("CF-Connecting-IP")):
		o.ClientIP = strings.TrimSpace(r.Header.Get("CF-Connecting-IP"))
	case r.Header.Get("X-Forwarded-For") != "":
		// Walk right to left: the first address that isn't one of our proxies is the visitor.
		parts := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		for i := len(parts) - 1; i >= 0; i-- {
			ip := strings.TrimSpace(parts[i])
			if validIP(ip) {
				o.ClientIP = ip
				if !trusted.Contains(ip) {
					break
				}
			}
		}
	case validIP(r.Header.Get("X-Real-IP")):
		o.ClientIP = strings.TrimSpace(r.Header.Get("X-Real-IP"))
	}
	if p := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0])); p == "https" || p == "http" {
		o.Scheme = p
	} else if strings.Contains(r.Header.Get("CF-Visitor"), `"https"`) {
		o.Scheme = "https"
	}
	if h := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Host"), ",")[0]); h != "" {
		o.Host = strings.ToLower(h)
	}
	if c := strings.ToUpper(strings.TrimSpace(r.Header.Get("CF-IPCountry"))); len(c) == 2 {
		o.Country = c
	}
	o.CFRay = r.Header.Get("CF-Ray")
	return o
}

func validIP(s string) bool { return net.ParseIP(strings.TrimSpace(s)) != nil }

// IsLoopbackHost is true for names that only mean "this machine". Seeing one through a
// tunnel usually means cloudflared rewrote the Host header (httpHostHeader).
func IsLoopbackHost(h string) bool {
	if i := strings.LastIndexByte(h, ':'); i > 0 && !strings.HasSuffix(h, "]") {
		h = h[:i]
	}
	h = strings.Trim(h, "[]")
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// IPList matches addresses and CIDR ranges.
type IPList struct{ nets []*net.IPNet }

func ParseIPList(entries []string) IPList {
	var l IPList
	for _, e := range entries {
		e = strings.TrimSpace(e)
		if !strings.Contains(e, "/") {
			if strings.Contains(e, ":") {
				e += "/128"
			} else {
				e += "/32"
			}
		}
		if _, n, err := net.ParseCIDR(e); err == nil {
			l.nets = append(l.nets, n)
		}
	}
	return l
}

func (l IPList) Contains(ip string) bool {
	p := net.ParseIP(ip)
	if p == nil {
		return false
	}
	for _, n := range l.nets {
		if n.Contains(p) {
			return true
		}
	}
	return false
}
