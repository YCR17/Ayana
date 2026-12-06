package telemetry

import (
	"sort"
	"sync"
	"time"
)

// Record is one finished request, as the Requests tab shows it.
type Record struct {
	RayID             string            `json:"ray_id"`
	Time              time.Time         `json:"time"`
	DomainID          string            `json:"domain_id"`
	Host              string            `json:"host"`
	Method            string            `json:"method"`
	Path              string            `json:"path"`
	Status            int               `json:"status"`
	LatencyMs         float64           `json:"latency_ms"`
	Upstream          string            `json:"upstream"`
	Service           string            `json:"service,omitempty"` // the pool key of the service that answered (its ID), for the Services page
	ClientIP         string            `json:"client_ip"`
	Country           string            `json:"country,omitempty"`
	Scheme            string            `json:"scheme"`
	ViaProxy          bool              `json:"via_proxy"`
	CFRay             string            `json:"cf_ray,omitempty"`
	Blocked           string            `json:"blocked,omitempty"` // which check stopped it: rate_limit, geo_ip, auth, waf
	Cache             string            `json:"cache,omitempty"`   // HIT | MISS | COALESCED when the site caches
	RequestHeaders    map[string]string `json:"request_headers,omitempty"`
	Sanitized         bool              `json:"sanitized"`
	RawResponse       string            `json:"raw_response,omitempty"`
	SanitizedResponse string            `json:"sanitized_response,omitempty"`
	Edges             []string          `json:"edges,omitempty"` // the route cables it took, in order (the map lights them)
	Rewrites          int               `json:"rewrites,omitempty"` // replacements a body rewrite step made in the answer
}

// Stats is the live state of one domain or one cable on the canvas.
type Stats struct {
	RPS      float64   `json:"rps"`
	P95Ms    float64   `json:"p95_ms"`
	ErrorPct float64   `json:"error_pct"`
	Series   []float64 `json:"series,omitempty"` // requests per second, oldest first
	// Checks: per check, how many requests it acted on in the last minute (sites only):
	// rate_limit, geo_ip, waf, auth, loop (stopped there), cache_hit, cleaned.
	Checks map[string]int `json:"checks,omitempty"`
}

const window = 60 // seconds of history kept per counter

type bucket struct {
	sec       int64
	count     int
	errors    int
	latencies []float64 // capped sample
}

type counter struct {
	buckets [window]bucket
}

func (c *counter) add(sec int64, ms float64, isErr bool) {
	b := &c.buckets[sec%window]
	if b.sec != sec {
		*b = bucket{sec: sec}
	}
	b.count++
	if isErr {
		b.errors++
	}
	if len(b.latencies) < 128 {
		b.latencies = append(b.latencies, ms)
	}
}

// stats over the last `span` whole seconds (the current second is still filling).
func (c *counter) stats(now int64, span int, series bool) Stats {
	var count, errs int
	var lat []float64
	var s []float64
	for i := window - 1; i >= 1; i-- {
		sec := now - int64(i)
		b := c.buckets[sec%window]
		n := 0
		if b.sec == sec {
			n = b.count
			if i <= span {
				count += b.count
				errs += b.errors
				lat = append(lat, b.latencies...)
			}
		}
		if series {
			s = append(s, float64(n))
		}
	}
	out := Stats{RPS: float64(count) / float64(span), Series: s}
	if count > 0 {
		out.ErrorPct = 100 * float64(errs) / float64(count)
	}
	if len(lat) > 0 {
		sort.Float64s(lat)
		out.P95Ms = lat[int(float64(len(lat)-1)*0.95)]
	}
	return out
}

// Hub collects records in a ring buffer and keeps per-second counters for domains and edges.
// Lite mode keeps everything in memory; cluster mode will ship records to ClickHouse.
type Hub struct {
	mu      sync.Mutex
	ring    []Record
	next    int
	full    bool
	domains map[string]*counter
	edges   map[string]*counter // domainID + "/" + edgeID
	svcs    map[string]*counter // the service that answered (Record.Service)
	subs    map[chan Record]struct{}
	now     func() time.Time

	checks      map[string]*counter       // domainID + "#" + check (history.go)
	siteMinutes map[string]*minuteCounter // domainID
	edgeMinutes map[string]*minuteCounter // domainID + "/" + edgeID

	waf       []WAFEvent // firewall events, a ring of their own (see waf.go)
	wafNext   int
	wafFull   bool
	wafCounts map[string]*wafCounter
}

// New keeps the last `size` requests.
func New(size int) *Hub {
	if size <= 0 {
		size = 10000
	}
	return &Hub{
		ring: make([]Record, size), domains: map[string]*counter{}, edges: map[string]*counter{}, svcs: map[string]*counter{}, subs: map[chan Record]struct{}{}, now: time.Now,
		checks: map[string]*counter{}, siteMinutes: map[string]*minuteCounter{}, edgeMinutes: map[string]*minuteCounter{},
	}
}

// Observe stores a finished request and updates the counters it passed through.
func (h *Hub) Observe(r Record) {
	isErr := r.Status >= 500
	sec := r.Time.Unix()
	h.mu.Lock()
	h.ring[h.next] = r
	h.next = (h.next + 1) % len(h.ring)
	if h.next == 0 {
		h.full = true
	}
	if r.Service != "" {
		h.counterFor(h.svcs, r.Service).add(sec, r.LatencyMs, isErr)
	}
	if r.DomainID != "" {
		h.counterFor(h.domains, r.DomainID).add(sec, r.LatencyMs, isErr)
		for _, e := range r.Edges {
			h.counterFor(h.edges, r.DomainID+"/"+e).add(sec, r.LatencyMs, isErr)
		}
		h.observeExtra(r)
	}
	subs := make([]chan Record, 0, len(h.subs))
	for c := range h.subs {
		subs = append(subs, c)
	}
	h.mu.Unlock()

	for _, c := range subs {
		select {
		case c <- r:
		default: // a slow listener misses records rather than slowing the proxy
		}
	}
}

func (h *Hub) counterFor(m map[string]*counter, key string) *counter {
	c, ok := m[key]
	if !ok {
		c = &counter{}
		m[key] = c
	}
	return c
}

// Recent returns up to limit records for a domain ("" for all), newest first.
func (h *Hub) Recent(domainID string, limit int) []Record {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := h.next
	if h.full {
		n = len(h.ring)
	}
	out := []Record{}
	for i := 0; i < n && len(out) < limit; i++ {
		idx := (h.next - 1 - i + len(h.ring)) % len(h.ring)
		r := h.ring[idx]
		if r.RayID == "" {
			continue
		}
		if domainID == "" || r.DomainID == domainID {
			out = append(out, r)
		}
	}
	return out
}

// Find looks a request up by its ray ID, while it is still in the buffer.
func (h *Hub) Find(rayID string) (Record, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, r := range h.ring {
		if r.RayID == rayID {
			return r, true
		}
	}
	return Record{}, false
}

// DomainStats returns live stats for every domain seen: the requests per second over the last 10
// seconds (it is a live number), and the p95 and error rate over the last minute, so a site that
// sees a request now and then does not read zero in between.
func (h *Hub) DomainStats() map[string]Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now().Unix()
	out := map[string]Stats{}
	for id, c := range h.domains {
		s := c.stats(now, 10, true)
		if m := c.stats(now, window-1, false); m.RPS > 0 {
			s.P95Ms, s.ErrorPct = m.P95Ms, m.ErrorPct
		}
		s.Checks = h.checksOf(id, now)
		out[id] = s
	}
	return out
}

// EdgeStats returns live stats for every cable of one domain, keyed by edge ID.
func (h *Hub) EdgeStats(domainID string) map[string]Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now().Unix()
	prefix := domainID + "/"
	out := map[string]Stats{}
	for k, c := range h.edges {
		if len(k) > len(prefix) && k[:len(prefix)] == prefix {
			out[k[len(prefix):]] = c.stats(now, 10, false)
		}
	}
	return out
}

// ServiceStats returns what every service that answered lately did over the last minute: the
// requests per second, the p95 time it took, the errors, and the busy-ness second by second.
// A minute, not the ten seconds of a site: a service may see a request now and then, and its
// card would otherwise be empty between them.
func (h *Hub) ServiceStats() map[string]Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now().Unix()
	out := make(map[string]Stats, len(h.svcs))
	for id, c := range h.svcs {
		out[id] = c.stats(now, window-1, true)
	}
	return out
}

// Subscribe streams new records until cancel is called.
func (h *Hub) Subscribe() (<-chan Record, func()) {
	c := make(chan Record, 256)
	h.mu.Lock()
	h.subs[c] = struct{}{}
	h.mu.Unlock()
	return c, func() {
		h.mu.Lock()
		delete(h.subs, c)
		h.mu.Unlock()
	}
}
