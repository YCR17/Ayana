package router

import (
	"fmt"
	"log/slog"
	mrand "math/rand/v2"
	"time"
)

/* A split that runs a canary by itself: the new branch gets 5%, then 25, 50 and all of it, a
level at a time, and goes back to nothing as soon as it answers worse than it may. The state is
in memory: after a restart the canary starts again from the first level. */

var canaryLevels = [...]int{5, 25, 50, 100}

const canaryEnough = 10 // answers of the new branch before it is judged

type canaryState struct {
	level  int
	since  time.Time
	n, bad int
	total  time.Duration
	rolled string // why it went back; "" while running
}

// CanaryInfo is where a canary stands.
type CanaryInfo struct {
	Percent  int       `json:"percent"`
	State    string    `json:"state"` // running | done | rolled_back
	Reason   string    `json:"reason,omitempty"`
	Since    time.Time `json:"since"` // of this level
	Requests int       `json:"requests"`
	Errors   int       `json:"errors"`
}

func (s *canaryState) percent() int {
	if s.rolled != "" {
		return 0
	}
	return canaryLevels[s.level]
}

// advance moves up a level once this one has lasted and been tried enough.
func (s *canaryState) advance(now time.Time, every time.Duration) {
	if s.rolled != "" || now.Sub(s.since) < every || s.n < canaryEnough {
		return
	}
	// At the top the counts start over too, so old good answers don't hide new bad ones.
	s.level = min(s.level+1, len(canaryLevels)-1)
	s.since, s.n, s.bad, s.total = now, 0, 0, 0
}

// judge counts one answer of the new branch and reports why it must go back, if it must.
func (s *canaryState) judge(bad bool, took time.Duration, maxErrors, maxMs int) string {
	if s.rolled != "" {
		return ""
	}
	s.n++
	s.total += took
	if bad {
		s.bad++
	}
	if s.n < canaryEnough {
		return ""
	}
	if s.bad*100 > maxErrors*s.n {
		s.rolled = fmt.Sprintf("%d of %d requests failed", s.bad, s.n)
	} else if avg := s.total / time.Duration(s.n); maxMs > 0 && avg > time.Duration(maxMs)*time.Millisecond {
		s.rolled = fmt.Sprintf("answers took %d ms on average", avg.Milliseconds())
	}
	return s.rolled
}

// canaryFor is the state of a split's canary, made new when its new branch changes. Call with
// rt.watch.mu held.
func (rt *Router) canaryFor(key string) *canaryState {
	if rt.watch.canaries == nil {
		rt.watch.canaries = map[string]*canaryState{}
	}
	s := rt.watch.canaries[key]
	if s == nil {
		s = &canaryState{since: time.Now()}
		rt.watch.canaries[key] = s
	}
	return s
}

// Canary reports where the canary of a split stands (exit is the cable to the new branch).
func (rt *Router) Canary(siteID, stepID, exit string) CanaryInfo {
	rt.watch.mu.Lock()
	defer rt.watch.mu.Unlock()
	s := rt.canaryFor(siteID + "/" + stepID + "/" + exit)
	i := CanaryInfo{Percent: s.percent(), State: "running", Reason: s.rolled, Since: s.since, Requests: s.n, Errors: s.bad}
	switch {
	case s.rolled != "":
		i.State = "rolled_back"
	case s.level == len(canaryLevels)-1:
		i.State = "done"
	}
	return i
}

// RestartCanary starts a canary over from the first level.
func (rt *Router) RestartCanary(siteID, stepID, exit string) {
	rt.watch.mu.Lock()
	defer rt.watch.mu.Unlock()
	delete(rt.watch.canaries, siteID+"/"+stepID+"/"+exit)
}

// canary sends the request to the new branch or the old one by the level reached. A new branch
// that fails is covered by the old one when the request can be sent again.
func (rt *Router) canary(x *exchange, n *node, retryable bool) bool {
	var fresh, old *link
	for _, l := range n.out {
		if l.id == n.cfg.Canary {
			fresh = l
		} else if old == nil {
			old = l
		}
	}
	if fresh == nil || old == nil {
		if !retryable {
			rt.fail(x, 502, "no_route")
		}
		return true
	}
	key := x.site.d.ID + "/" + n.cfg.ID + "/" + fresh.id
	every := time.Duration(n.cfg.CanaryMinutes) * time.Minute
	if every <= 0 {
		every = 10 * time.Minute
	}
	rt.watch.mu.Lock()
	s := rt.canaryFor(key)
	s.advance(time.Now(), every)
	percent := s.percent()
	rt.watch.mu.Unlock()

	take := false
	if percent > 0 {
		a, b := *fresh, *old
		a.weight, b.weight = percent, 100-percent
		if n.cfg.StickyBy != "" {
			take = rt.stickyPick(x, n, []*link{&a, &b}, 100).id == fresh.id
		} else {
			take = mrand.IntN(100) < percent
		}
	}
	if !take {
		return rt.tryInOrder(x, []*link{old}, 1, retryable)
	}

	covered := x.replayable()
	orig := x.w
	w := &statusWriter{ResponseWriter: orig}
	x.w = w
	x.rec.Edges = append(x.rec.Edges, fresh.id)
	start := time.Now()
	failed := true
	if rt.reachable(fresh.to, start) {
		failed = rt.walk(x, fresh.to, covered || retryable)
	}
	x.w = orig

	if x.r.Context().Err() == nil {
		took := time.Since(start)
		if x.r.Header.Get("Upgrade") != "" {
			took = 0 // a socket stays open as long as it likes
		}
		limit := n.cfg.CanaryErrors
		if limit <= 0 {
			limit = 5
		}
		rt.watch.mu.Lock()
		why := rt.canaryFor(key).judge(failed && w.status == 0 || w.Status() >= 500, took, limit, n.cfg.CanaryMs)
		rt.watch.mu.Unlock()
		if why != "" {
			slog.Warn("canary rolled back", "site", x.site.d.Host, "step", n.cfg.ID, "why", why)
		}
	}
	if !failed || w.status != 0 {
		return failed
	}
	if covered {
		return rt.tryInOrder(x, []*link{old}, 1, retryable)
	}
	if !retryable {
		rt.fail(x, 503, "no_healthy_upstream")
	}
	return true
}
