package telemetry

import "time"

// WAFEvent is one request the firewall flagged: what it looked at, which rule fired and
// whether it was stopped. The shape matches the dashboard's WafEvent.
type WAFEvent struct {
	ID       string    `json:"id"`
	RayID    string    `json:"ray_id"`
	Time     time.Time `json:"time"`
	DomainID string    `json:"domain_id"`
	Host     string    `json:"host"`
	Method   string    `json:"method"`
	Path     string    `json:"path"`
	RuleID   string    `json:"rule_id"`
	RuleMsg  string    `json:"rule_msg"`
	Category string    `json:"category"` // SQLi | XSS | RCE | LFI | Protocol
	Severity int       `json:"severity"`
	Action   string    `json:"action"` // logged | blocked
	ClientIP string    `json:"client_ip"`
	Country  string    `json:"country"`
	Variable string    `json:"variable"`
	Payload  string    `json:"payload"`
	Match    Span      `json:"match"`
	Rules    []string  `json:"rules"` // every attack rule that fired, strongest first
}

// Span marks the part of a payload that matched.
type Span struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// WAFCounts is one site's firewall activity since the edge started.
type WAFCounts struct {
	Blocked    int            `json:"blocked"`
	Logged     int            `json:"logged"`
	ByCategory map[string]int `json:"by_category"`
	Hourly     []int          `json:"hourly"` // flagged requests per hour, last 24, oldest first
}

const wafRingSize = 2000

type wafCounter struct {
	blocked, logged int
	cats            map[string]int
	hours           [24]struct {
		hour int64
		n    int
	}
}

// ObserveWAF stores a firewall event and counts it for its site.
func (h *Hub) ObserveWAF(e WAFEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.waf == nil {
		h.waf = make([]WAFEvent, wafRingSize)
		h.wafCounts = map[string]*wafCounter{}
	}
	h.waf[h.wafNext] = e
	h.wafNext = (h.wafNext + 1) % len(h.waf)
	if h.wafNext == 0 {
		h.wafFull = true
	}
	c := h.wafCounts[e.DomainID]
	if c == nil {
		c = &wafCounter{cats: map[string]int{}}
		h.wafCounts[e.DomainID] = c
	}
	if e.Action == "blocked" {
		c.blocked++
	} else {
		c.logged++
	}
	c.cats[e.Category]++
	hr := e.Time.Unix() / 3600
	b := &c.hours[hr%24]
	if b.hour != hr {
		b.hour, b.n = hr, 0
	}
	b.n++
}

// WAFEvents returns up to limit firewall events for a site ("" for all), newest first.
func (h *Hub) WAFEvents(domainID string, limit int) []WAFEvent {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []WAFEvent{}
	if h.waf == nil {
		return out
	}
	n := h.wafNext
	if h.wafFull {
		n = len(h.waf)
	}
	for i := 0; i < n && len(out) < limit; i++ {
		e := h.waf[(h.wafNext-1-i+len(h.waf))%len(h.waf)]
		if e.ID != "" && (domainID == "" || e.DomainID == domainID) {
			out = append(out, e)
		}
	}
	return out
}

// WAFCounts returns a site's firewall counts.
func (h *Hub) WAFCounts(domainID string) WAFCounts {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := WAFCounts{ByCategory: map[string]int{}, Hourly: make([]int, 24)}
	c := h.wafCounts[domainID]
	if c == nil {
		return out
	}
	out.Blocked, out.Logged = c.blocked, c.logged
	for k, v := range c.cats {
		out.ByCategory[k] = v
	}
	now := h.now().Unix() / 3600
	for i := 0; i < 24; i++ {
		hr := now - int64(23-i)
		if b := c.hours[hr%24]; b.hour == hr {
			out.Hourly[i] = b.n
		}
	}
	return out
}
