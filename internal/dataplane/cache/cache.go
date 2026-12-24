package cache

import (
	"container/list"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Entry is one stored answer, already cleaned by the error sanitizer.
type Entry struct {
	Status  int
	Header  http.Header
	Body    []byte
	Stored  time.Time
	Expires time.Time
	// Stale is how long past Expires the answer is still held, to stand in when the service fails.
	Stale time.Duration

	site, key, uri string
	size           int64
	elem           *list.Element
}

// Stats is one site's cache, as the dashboard shows it.
type Stats struct {
	Entries   int   `json:"entries"`
	Bytes     int64 `json:"bytes"`
	Hits      int64 `json:"hits"`
	Misses    int64 `json:"misses"`
	Coalesced int64 `json:"coalesced"`
}

type counters struct{ hits, misses, coalesced int64 }

// call is one upstream request that identical concurrent requests wait for.
type call struct {
	done  chan struct{}
	entry *Entry // nil when the answer could not be shared
}

// Store is the edge cache for every site: one memory budget, least recently used goes first.
type Store struct {
	mu      sync.Mutex
	max     int64
	used    int64
	lru     *list.List // front = most recently used
	items   map[string]*Entry
	counts  map[string]*counters
	flights map[string]*call
	now     func() time.Time
}

// New makes a cache that holds at most maxBytes of answers.
func New(maxBytes int64) *Store {
	return &Store{max: maxBytes, lru: list.New(), items: map[string]*Entry{}, counts: map[string]*counters{}, flights: map[string]*call{}, now: time.Now}
}

func (s *Store) countersFor(site string) *counters {
	c := s.counts[site]
	if c == nil {
		c = &counters{}
		s.counts[site] = c
	}
	return c
}

// Get returns a fresh entry. An expired one is dropped, unless it is still held to stand in
// for a failing service (Stale).
func (s *Store) Get(key string) (*Entry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.items[key]
	if !ok {
		return nil, false
	}
	if now := s.now(); !now.Before(e.Expires) {
		if !now.Before(e.Expires.Add(e.Stale)) {
			s.remove(e)
		}
		return nil, false
	}
	s.lru.MoveToFront(e.elem)
	return e, true
}

// Stale returns an answer that may stand in for a failing service: fresh, or expired no longer
// ago than its Stale.
func (s *Store) Stale(key string) (*Entry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.items[key]
	if !ok || e.Stale <= 0 || !s.now().Before(e.Expires.Add(e.Stale)) {
		return nil, false
	}
	return e, true
}

// Put stores an answer for ttl. Answers bigger than the whole budget are not stored.
func (s *Store) Put(site, key, uri string, e *Entry, ttl time.Duration) {
	size := int64(len(e.Body) + len(key) + 256)
	for k, vs := range e.Header {
		size += int64(len(k))
		for _, v := range vs {
			size += int64(len(v))
		}
	}
	if size > s.max {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.items[key]; ok {
		s.remove(old)
	}
	now := s.now()
	e.site, e.key, e.uri, e.size, e.Stored, e.Expires = site, key, uri, size, now, now.Add(ttl)
	e.elem = s.lru.PushFront(e)
	s.items[key] = e
	s.used += size
	for s.used > s.max {
		s.remove(s.lru.Back().Value.(*Entry))
	}
}

func (s *Store) remove(e *Entry) {
	s.lru.Remove(e.elem)
	delete(s.items, e.key)
	s.used -= e.size
}

// Count records how a request was answered: "HIT", "MISS" or "COALESCED".
func (s *Store) Count(site, how string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.countersFor(site)
	switch how {
	case "HIT":
		c.hits++
	case "MISS":
		c.misses++
	case "COALESCED":
		c.coalesced++
	}
}

// Join is request coalescing. The first caller for a key leads (lead == true) and must call
// Finish; later callers get a wait function that returns the leader's answer, or nil when it
// could not be shared and they should ask the service themselves.
func (s *Store) Join(key string) (lead bool, wait func(done <-chan struct{}) *Entry) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c, ok := s.flights[key]; ok {
		return false, func(cancel <-chan struct{}) *Entry {
			select {
			case <-c.done:
				return c.entry
			case <-cancel:
				return nil
			}
		}
	}
	s.flights[key] = &call{done: make(chan struct{})}
	return true, nil
}

// Finish hands the leader's answer (nil if it can't be shared) to everyone waiting on key.
func (s *Store) Finish(key string, e *Entry) {
	s.mu.Lock()
	c, ok := s.flights[key]
	delete(s.flights, key)
	s.mu.Unlock()
	if ok {
		c.entry = e
		close(c.done)
	}
}

// Purge drops a site's answers whose path starts with prefix ("" drops them all).
func (s *Store) Purge(site, prefix string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, e := range s.items {
		if e.site == site && strings.HasPrefix(e.uri, prefix) {
			s.remove(e)
			n++
		}
	}
	return n
}

// Keep drops the answers of every site not in sites (removed, or cache switched off).
func (s *Store) Keep(sites map[string]bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.items {
		if !sites[e.site] {
			s.remove(e)
		}
	}
}

// SiteStats is one site's cache size and counters.
func (s *Store) SiteStats(site string) Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	var st Stats
	now := s.now()
	for _, e := range s.items {
		if e.site == site && now.Before(e.Expires) {
			st.Entries++
			st.Bytes += int64(len(e.Body))
		}
	}
	if c := s.counts[site]; c != nil {
		st.Hits, st.Misses, st.Coalesced = c.hits, c.misses, c.coalesced
	}
	return st
}

/* ---------------- what may be cached ---------------- */

// Eligible says whether a request may be answered from, or stored in, the cache.
func Eligible(r *http.Request, paths []string) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	// Answers for a signed-in person are theirs alone.
	if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
		return false
	}
	if len(paths) == 0 {
		return true
	}
	for _, p := range paths {
		if strings.HasPrefix(r.URL.Path, p) {
			return true
		}
	}
	return false
}

// Key identifies an answer: site, address, path and query, and the compression the
// visitor accepts (a gzip body must never reach someone who can't read it).
func Key(site, host string, r *http.Request) string {
	enc := ""
	ae := r.Header.Get("Accept-Encoding")
	switch {
	case strings.Contains(ae, "br"):
		enc = "br"
	case strings.Contains(ae, "gzip"):
		enc = "gzip"
	}
	return site + "\x00" + strings.ToLower(host) + r.URL.RequestURI() + "\x00" + enc
}

var cacheableStatus = map[int]bool{200: true, 203: true, 301: true, 404: true}

// Storable says whether an answer may be kept and shared.
func Storable(status int, h http.Header) bool {
	if !cacheableStatus[status] || h.Get("Set-Cookie") != "" {
		return false
	}
	cc := strings.ToLower(strings.Join(h.Values("Cache-Control"), ","))
	if strings.Contains(cc, "no-store") || strings.Contains(cc, "private") {
		return false
	}
	// Answers that differ by more than compression can't be told apart by our key.
	for _, v := range h.Values("Vary") {
		for _, f := range strings.Split(v, ",") {
			if f = strings.TrimSpace(strings.ToLower(f)); f != "" && f != "accept-encoding" {
				return false
			}
		}
	}
	return true
}

// Headers that describe one exchange, not the answer.
var perExchange = []string{"Ayana-Ray", "Ayana-Cache", "Date", "Age", "Connection", "Keep-Alive", "Transfer-Encoding", "Trailer", "Upgrade", "Proxy-Connection"}

// StoredHeader copies the headers worth keeping with an answer.
func StoredHeader(h http.Header) http.Header {
	out := h.Clone()
	for _, k := range perExchange {
		out.Del(k)
	}
	return out
}

/* ---------------- capturing an answer on its way out ---------------- */

// Recorder sits between the router and the visitor: everything passes straight through,
// and a copy is kept while it still fits the size limit.
type Recorder struct {
	http.ResponseWriter
	On      bool // false: pass through only (a cached answer being replayed)
	limit   int
	status  int
	header  http.Header
	body    []byte
	tooBig  bool
	written bool
}

func NewRecorder(w http.ResponseWriter, limitBytes int) *Recorder {
	return &Recorder{ResponseWriter: w, limit: limitBytes}
}

func (c *Recorder) WriteHeader(code int) {
	if !c.written {
		c.written = true
		c.status = code
		if c.On {
			c.header = c.ResponseWriter.Header().Clone()
		}
	}
	c.ResponseWriter.WriteHeader(code)
}

func (c *Recorder) Write(p []byte) (int, error) {
	if !c.written {
		c.WriteHeader(http.StatusOK)
	}
	if c.On && !c.tooBig {
		if len(c.body)+len(p) > c.limit {
			c.tooBig, c.body = true, nil
		} else {
			c.body = append(c.body, p...)
		}
	}
	return c.ResponseWriter.Write(p)
}

func (c *Recorder) Flush() {
	if f, ok := c.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (c *Recorder) Unwrap() http.ResponseWriter { return c.ResponseWriter }

// Entry is the answer that went out, or nil when it may not be stored.
func (c *Recorder) Entry() *Entry {
	if !c.On || !c.written || c.tooBig || !Storable(c.status, c.header) {
		return nil
	}
	return &Entry{Status: c.status, Header: StoredHeader(c.header), Body: append([]byte(nil), c.body...)}
}
