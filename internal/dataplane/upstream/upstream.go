package upstream

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Health of a target as the health checker last saw it.
type Health int32

const (
	Unknown Health = iota
	Healthy
	Down
)

func (h Health) String() string {
	switch h {
	case Healthy:
		return "healthy"
	case Down:
		return "down"
	}
	return "unknown"
}

// Spec describes one backend address and how to watch it.
type Spec struct {
	Key           string // service ID, or the address for one-off upstreams
	Name          string
	URL           *url.URL
	HealthPath    string
	HealthTCP     bool // only dial the port; send no HTTP request
	Interval      time.Duration
	Timeout       time.Duration
	SkipTLSVerify bool
	HostHeader    string
}

// Target is a live backend: its transport, health and breaker state. Shared by every
// route that points at it, so a swap of the routing table keeps health and in-flight work.
type Target struct {
	Spec      Spec
	Transport *http.Transport
	health    atomic.Int32
	inflight  atomic.Int64
	breaker   breaker
	stop      context.CancelFunc
}

func (t *Target) Health() Health  { return Health(t.health.Load()) }
func (t *Target) InFlight() int64 { return t.inflight.Load() }
func (t *Target) Begin()          { t.inflight.Add(1) }
func (t *Target) End()            { t.inflight.Add(-1) }

// Available reports whether new traffic may go here: not known down and breaker not open.
func (t *Target) Available(now time.Time) bool {
	return t.Health() != Down && t.breaker.allow(now)
}

// Report feeds one request's outcome to the breaker.
func (t *Target) Report(now time.Time, failed bool, threshold int, cooldown time.Duration) {
	t.breaker.report(now, failed, threshold, cooldown)
}

// BreakerOpen reports whether the breaker is currently cutting this target off.
func (t *Target) BreakerOpen(now time.Time) bool { return !t.breaker.allow(now) }

/* ---------------- Circuit breaker ---------------- */

// breaker trips when the error rate over the last 10 seconds reaches the threshold (with at
// least 10 requests), stays open for the cooldown, then lets one probe through (half-open).
type breaker struct {
	mu        sync.Mutex
	buckets   [10]struct{ sec, total, failed int64 }
	openUntil time.Time
	probing   bool
}

func (b *breaker) allow(now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.openUntil.IsZero() || now.After(b.openUntil) && !b.probing {
		if !b.openUntil.IsZero() {
			b.probing = true // half-open: this request is the probe
		}
		return true
	}
	return false
}

func (b *breaker) report(now time.Time, failed bool, threshold int, cooldown time.Duration) {
	if threshold <= 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.probing {
		b.probing = false
		if failed {
			b.openUntil = now.Add(cooldown)
		} else {
			b.openUntil = time.Time{}
			b.buckets = [10]struct{ sec, total, failed int64 }{}
		}
		return
	}
	sec := now.Unix()
	bk := &b.buckets[sec%10]
	if bk.sec != sec {
		*bk = struct{ sec, total, failed int64 }{sec: sec}
	}
	bk.total++
	if failed {
		bk.failed++
	}
	var total, bad int64
	for _, x := range b.buckets {
		if sec-x.sec < 10 {
			total += x.total
			bad += x.failed
		}
	}
	if total >= 10 && bad*100 >= int64(threshold)*total {
		b.openUntil = now.Add(cooldown)
	}
}

/* ---------------- Pool ---------------- */

// Pool owns every target and its health checker. Sync it with the current set of specs
// after each config change; unchanged targets keep their state.
type Pool struct {
	mu      sync.Mutex
	targets map[string]*Target
	// Targets a config change removed, still draining. A request that began on the previous
	// routing table can still find its target here, so a change never fails it.
	retiring map[string]*Target
	client   *http.Client
}

func NewPool() *Pool { return &Pool{targets: map[string]*Target{}, retiring: map[string]*Target{}} }

// How long the edge waits on a service; Settings → Routing shows these.
const (
	ConnectTimeout        = 5 * time.Second
	ResponseHeaderTimeout = 30 * time.Second
	IdleTimeout           = 90 * time.Second
)

func newTransport(skipVerify bool) *http.Transport {
	return &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: ConnectTimeout, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       IdleTimeout,
		TLSHandshakeTimeout:   ConnectTimeout,
		ResponseHeaderTimeout: ResponseHeaderTimeout,
		ForceAttemptHTTP2:     true,
		TLSClientConfig:       &tls.Config{InsecureSkipVerify: skipVerify}, //nolint:gosec // opt-in per service, for self-signed backends
	}
}

// Sync makes the pool match specs: new targets start their health checks, removed ones stop
// once their in-flight requests have drained (or after drain).
func (p *Pool) Sync(specs []Spec, drain time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	want := map[string]Spec{}
	for _, s := range specs {
		want[s.Key] = s
	}
	for key, t := range p.targets {
		s, keep := want[key]
		if keep && s.URL.String() == t.Spec.URL.String() && s.SkipTLSVerify == t.Spec.SkipTLSVerify {
			t.Spec = s // health path or interval may change without a reconnect
			continue
		}
		delete(p.targets, key)
		p.retiring[key] = t
		go p.retire(key, t, drain)
	}
	for key, s := range want {
		if _, ok := p.targets[key]; ok {
			continue
		}
		t := &Target{Spec: s, Transport: newTransport(s.SkipTLSVerify)}
		t.health.Store(int32(Unknown))
		ctx, cancel := context.WithCancel(context.Background())
		t.stop = cancel
		p.targets[key] = t
		go check(ctx, t)
	}
}

// Get returns the live target for a key, or one still draining after a config change took it
// out (for requests that started before the change).
func (p *Pool) Get(key string) *Target {
	p.mu.Lock()
	defer p.mu.Unlock()
	if t, ok := p.targets[key]; ok {
		return t
	}
	return p.retiring[key]
}

// All returns every live target, for the dashboard's service health.
func (p *Pool) All() []*Target {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]*Target, 0, len(p.targets))
	for _, t := range p.targets {
		out = append(out, t)
	}
	return out
}

// Close stops every health checker.
func (p *Pool) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, t := range p.targets {
		t.stop()
		delete(p.targets, k)
	}
	for k, t := range p.retiring {
		t.stop()
		delete(p.retiring, k)
	}
}

// retireGrace is how long a removed target stays findable even with nothing in flight: long
// enough for requests already walking the previous routing table to reach it.
const retireGrace = 10 * time.Second

// retire waits for in-flight requests to finish (connection draining), then closes idle
// connections. Long streams (WebSocket, SSE) are cut after the drain timeout.
func (p *Pool) retire(key string, t *Target, drain time.Duration) {
	t.stop()
	deadline := time.Now().Add(drain)
	time.Sleep(min(retireGrace, drain))
	for t.InFlight() > 0 && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	p.mu.Lock()
	if p.retiring[key] == t {
		delete(p.retiring, key)
	}
	p.mu.Unlock()
	t.Transport.CloseIdleConnections()
}

func check(ctx context.Context, t *Target) {
	probe := func() {
		spec := t.Spec
		if spec.HealthTCP {
			if _, err := ProbeTCP(ctx, spec.URL, spec.Timeout); err != nil {
				t.health.Store(int32(Down))
			} else {
				t.health.Store(int32(Healthy))
			}
			return
		}
		u := *spec.URL
		u.Path = strings.TrimRight(u.Path, "/") + spec.HealthPath
		cctx, cancel := context.WithTimeout(ctx, spec.Timeout)
		defer cancel()
		req, _ := http.NewRequestWithContext(cctx, http.MethodGet, u.String(), nil)
		if spec.HostHeader != "" {
			req.Host = spec.HostHeader
		}
		req.Header.Set("User-Agent", "ayana-health/0.1")
		resp, err := (&http.Client{Transport: t.Transport}).Do(req)
		if err != nil {
			t.health.Store(int32(Down))
			return
		}
		resp.Body.Close()
		if resp.StatusCode >= 200 && resp.StatusCode < 400 {
			t.health.Store(int32(Healthy))
		} else {
			t.health.Store(int32(Down))
		}
	}
	probe()
	for {
		interval := t.Spec.Interval
		if interval <= 0 {
			interval = 10 * time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
			probe()
		}
	}
}

// ProbeTCP opens a connection to the address's host and port and closes it again, saying
// nothing: for services that do not answer a plain HTTP request. A missing port is the
// scheme's own (80, or 443 for https).
func ProbeTCP(ctx context.Context, u *url.URL, timeout time.Duration) (time.Duration, error) {
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	start := time.Now()
	c, err := (&net.Dialer{}).DialContext(cctx, "tcp", net.JoinHostPort(u.Hostname(), port))
	if err != nil {
		return time.Since(start), err
	}
	_ = c.Close()
	return time.Since(start), nil
}

// Probe tries an address once, for the dashboard's "Test connection" button.
func Probe(ctx context.Context, rawURL, path string, timeout time.Duration, skipVerify bool, header http.Header) (status int, took time.Duration, err error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return 0, 0, err
	}
	u.Path = strings.TrimRight(u.Path, "/") + path
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, _ := http.NewRequestWithContext(cctx, http.MethodGet, u.String(), nil)
	for k, vs := range header {
		req.Header[k] = vs
	}
	start := time.Now()
	resp, err := (&http.Client{Transport: newTransport(skipVerify)}).Do(req)
	if err != nil {
		return 0, time.Since(start), err
	}
	resp.Body.Close()
	return resp.StatusCode, time.Since(start), nil
}
