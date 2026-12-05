package telemetry

import "strings"

/*
  Two things the Topology map shows beside the live numbers:

  - Per-check counts: how many of a site's requests each check acted on in the last minute
    (stopped by the rate limit, the country filter, the firewall or the login wall; answered
    from the cache; cleaned by the error cleaner). They sit on the site's check cable.
  - Minutes: requests and errors per minute for the last hour, per site and per cable, for
    replaying the map back in time.
*/

const minutes = 60 // minutes of history kept per site and per cable

type minuteBucket struct {
	min    int64
	count  int
	errors int
}

type minuteCounter struct {
	b [minutes]minuteBucket
}

func (c *minuteCounter) add(min int64, isErr bool) {
	m := &c.b[min%minutes]
	if m.min != min {
		*m = minuteBucket{min: min}
	}
	m.count++
	if isErr {
		m.errors++
	}
}

// series is requests per second and error percent for each of the last `minutes` minutes,
// oldest first, ending with the minute before `now` (the current one is still filling).
func (c *minuteCounter) series(now int64) (rps, errPct []float64) {
	rps = make([]float64, minutes)
	errPct = make([]float64, minutes)
	for i := 0; i < minutes; i++ {
		min := now - int64(minutes-i)
		m := c.b[min%minutes]
		if m.min == min && m.count > 0 {
			rps[i] = float64(m.count) / 60
			errPct[i] = 100 * float64(m.errors) / float64(m.count)
		}
	}
	return rps, errPct
}

// checkKeys lists what a record says each check did to it.
func checkKeys(r Record) []string {
	var out []string
	if r.Blocked != "" {
		out = append(out, r.Blocked)
	}
	if r.Cache == "HIT" || r.Cache == "COALESCED" {
		out = append(out, "cache_hit")
	}
	if r.Sanitized {
		out = append(out, "cleaned")
	}
	return out
}

func (h *Hub) observeExtra(r Record) {
	min := r.Time.Unix() / 60
	isErr := r.Status >= 500
	h.minuteFor(h.siteMinutes, r.DomainID).add(min, isErr)
	for _, e := range r.Edges {
		h.minuteFor(h.edgeMinutes, r.DomainID+"/"+e).add(min, isErr)
	}
	for _, k := range checkKeys(r) {
		h.counterFor(h.checks, r.DomainID+"#"+k).add(r.Time.Unix(), r.LatencyMs, false)
	}
}

func (h *Hub) minuteFor(m map[string]*minuteCounter, key string) *minuteCounter {
	c, ok := m[key]
	if !ok {
		c = &minuteCounter{}
		m[key] = c
	}
	return c
}

// checksOf counts, per check, a site's requests it acted on over the last minute. Called
// with h.mu held.
func (h *Hub) checksOf(domainID string, now int64) map[string]int {
	prefix := domainID + "#"
	var out map[string]int
	for k, c := range h.checks {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		n := 0
		for i := 1; i < window; i++ {
			sec := now - int64(i)
			if b := c.buckets[sec%window]; b.sec == sec {
				n += b.count
			}
		}
		if n > 0 {
			if out == nil {
				out = map[string]int{}
			}
			out[k[len(prefix):]] = n
		}
	}
	return out
}

// Traffic is the last hour, minute by minute: when each minute started (unix seconds), and
// per site and per cable the requests per second and error percent in it.
type Traffic struct {
	Minutes []int64                      `json:"minutes"`
	Sites   map[string]Series            `json:"sites"`
	Edges   map[string]map[string]Series `json:"edges"` // site ID → edge ID → series
}

// Series is one line of the replay: oldest minute first.
type Series struct {
	RPS      []float64 `json:"rps"`
	ErrorPct []float64 `json:"error_pct"`
}

// History returns the last hour of traffic, for replaying the map.
func (h *Hub) History() Traffic {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now().Unix() / 60
	t := Traffic{Minutes: make([]int64, minutes), Sites: map[string]Series{}, Edges: map[string]map[string]Series{}}
	for i := range t.Minutes {
		t.Minutes[i] = (now - int64(minutes-i)) * 60
	}
	for id, c := range h.siteMinutes {
		rps, errs := c.series(now)
		t.Sites[id] = Series{RPS: rps, ErrorPct: errs}
	}
	for k, c := range h.edgeMinutes {
		site, edge, ok := strings.Cut(k, "/")
		if !ok {
			continue
		}
		if t.Edges[site] == nil {
			t.Edges[site] = map[string]Series{}
		}
		rps, errs := c.series(now)
		t.Edges[site][edge] = Series{RPS: rps, ErrorPct: errs}
	}
	return t
}

// Through returns up to limit recent requests of a site that went along one cable, newest first.
func (h *Hub) Through(domainID, edgeID string, limit int) []Record {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := h.next
	if h.full {
		n = len(h.ring)
	}
	out := []Record{}
	for i := 0; i < n && len(out) < limit; i++ {
		r := h.ring[(h.next-1-i+len(h.ring))%len(h.ring)]
		if r.RayID == "" || r.DomainID != domainID {
			continue
		}
		for _, e := range r.Edges {
			if e == edgeID {
				out = append(out, r)
				break
			}
		}
	}
	return out
}
