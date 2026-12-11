package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"ayana/internal/controlplane/validate"
	"ayana/pkg/config"
)

/* ---------------- diagnostics ---------------- */

// diagnostics tells the dashboard what the edge sees that a person should know about, such
// as cloudflared sending "Host: localhost" instead of the public name.
func (s *Server) diagnostics(w http.ResponseWriter, r *http.Request) {
	mis := s.Router.Misrouted()
	if mis == nil {
		mis = map[string]int64{}
	}
	trusted := s.Trusted
	if trusted == nil {
		trusted = []string{}
	}
	reply(w, 200, map[string]any{"misrouted_hosts": mis, "trusted_proxies": trusted})
}

/* ---------------- edge timeline ---------------- */

// Change is one line of a diff between two edge states.
type Change struct {
	Kind string `json:"kind"` // site | service
	ID   string `json:"id"`
	Name string `json:"name"` // host or service name
	Op   string `json:"op"`   // added | changed | removed
}

func publicState(st config.EdgeState) config.EdgeState {
	out := config.EdgeState{Sites: make([]config.Domain, len(st.Sites)), Services: st.Services}
	for i, d := range st.Sites {
		out.Sites[i] = public(d)
	}
	if out.Services == nil {
		out.Services = []config.Service{}
	}
	return out
}

// diffState lists what would change if the edge went from cur to next.
func diffState(cur, next config.EdgeState) []Change {
	out := []Change{}
	curSites := map[string]config.Domain{}
	for _, d := range cur.Sites {
		curSites[d.ID] = d
	}
	nextSites := map[string]bool{}
	for _, d := range next.Sites {
		nextSites[d.ID] = true
		c, ok := curSites[d.ID]
		switch {
		case !ok:
			out = append(out, Change{"site", d.ID, d.Label(), "added"})
		case !sameConfig(c, d):
			out = append(out, Change{"site", d.ID, d.Label(), "changed"})
		}
	}
	for _, d := range cur.Sites {
		if !nextSites[d.ID] {
			out = append(out, Change{"site", d.ID, d.Label(), "removed"})
		}
	}
	curSvc := map[string]config.Service{}
	for _, x := range cur.Services {
		curSvc[x.ID] = x
	}
	nextSvc := map[string]bool{}
	for _, x := range next.Services {
		nextSvc[x.ID] = true
		c, ok := curSvc[x.ID]
		switch {
		case !ok:
			out = append(out, Change{"service", x.ID, x.Name, "added"})
		case !sameService(c, x):
			out = append(out, Change{"service", x.ID, x.Name, "changed"})
		}
	}
	for _, x := range cur.Services {
		if !nextSvc[x.ID] {
			out = append(out, Change{"service", x.ID, x.Name, "removed"})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind > out[j].Kind // sites first
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func sameConfig(a, b config.Domain) bool {
	a, b = public(a), public(b)
	a.Version, b.Version = 0, 0
	a.UpdatedAt, b.UpdatedAt = time.Time{}, time.Time{}
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	return string(ja) == string(jb)
}

func sameService(a, b config.Service) bool {
	a.UpdatedAt, b.UpdatedAt = time.Time{}, time.Time{}
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	return string(ja) == string(jb)
}

func (s *Server) listEdgeSnapshots(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	snaps, err := s.Store.ListEdgeSnapshots(r.Context(), limit)
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, snaps)
}

func snapshotID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		reply(w, http.StatusBadRequest, apiError{Error: "Snapshot id must be a number"})
		return 0, false
	}
	return id, true
}

// getEdgeSnapshot returns one point on the timeline, plus what rolling back to it would change.
func (s *Server) getEdgeSnapshot(w http.ResponseWriter, r *http.Request) {
	id, ok := snapshotID(w, r)
	if !ok {
		return
	}
	snap, err := s.Store.GetEdgeSnapshot(r.Context(), id)
	if err != nil {
		s.fail(w, err)
		return
	}
	cur, err := s.Store.State(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	changes := diffState(cur, *snap.State)
	pub := publicState(*snap.State)
	snap.State = &pub
	reply(w, 200, map[string]any{"snapshot": snap, "changes": changes})
}

// takeSnapshot marks the edge as it is now, with a note ("before the migration").
func (s *Server) takeSnapshot(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Summary string `json:"summary"`
	}
	if !decode(w, r, &b) {
		return
	}
	summary := strings.TrimSpace(b.Summary)
	if summary == "" {
		summary = "Saved by hand"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snap, err := s.Store.SnapshotEdge(r.Context(), author(r), summary)
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, http.StatusCreated, snap)
}

// rollbackEdge makes every site and service match a snapshot. The rollback itself becomes a
// new point on the timeline, so it can be undone the same way.
func (s *Server) rollbackEdge(w http.ResponseWriter, r *http.Request) {
	id, ok := snapshotID(w, r)
	if !ok {
		return
	}
	snap, err := s.Store.GetEdgeSnapshot(r.Context(), id)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.replace(w, r, *snap.State, fmt.Sprintf("Rolled back to #%d", id))
}

// replace makes the edge match st, swaps the router and records the result. Callers hold s.mu.
func (s *Server) replace(w http.ResponseWriter, r *http.Request, st config.EdgeState, summary string) {
	cur, err := s.Store.State(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	changes := diffState(cur, st)
	if err := s.Store.Restore(r.Context(), st, author(r), summary); err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Reload(r.Context()); err != nil {
		s.fail(w, err)
		return
	}
	snap, err := s.Store.SnapshotEdge(r.Context(), author(r), summary)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.Log.Info("edge replaced", "summary", summary, "changes", len(changes))
	reply(w, 200, map[string]any{"snapshot": snap, "changes": changes})
}

/* ---------------- changeset ---------------- */

type changesetBody struct {
	Summary  string           `json:"summary"`
	Sites    []config.Domain  `json:"sites"`
	Services []config.Service `json:"services"`
}

// changeset applies several sites and services in one step: either all of them land or none.
// The Topology page uses it when one edit touches more than one site.
func (s *Server) changeset(w http.ResponseWriter, r *http.Request) {
	var b changesetBody
	if !decode(w, r, &b) {
		return
	}
	if len(b.Sites) == 0 && len(b.Services) == 0 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "The changeset is empty"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, err := s.Store.State(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	ids := map[string]bool{}
	for _, x := range cur.Services {
		ids[x.ID] = true
	}
	var problems []validate.Problem
	for i := range b.Services {
		x := &b.Services[i]
		if x.ID == "" {
			x.ID = randomID("svc_", 6)
		}
		x.Defaults()
		for _, p := range validate.Service(*x) {
			problems = append(problems, validate.Problem{Path: "services." + x.Name + "." + p.Path, Message: p.Message})
		}
		ids[x.ID] = true
	}
	curSites := map[string]config.Domain{}
	for _, d := range cur.Sites {
		curSites[d.ID] = d
	}
	for i := range b.Sites {
		d := &b.Sites[i]
		d.Host = strings.ToLower(strings.TrimSpace(d.Host))
		if d.ID == "" {
			d.ID = slug(d.Host)
		}
		if c, ok := curSites[d.ID]; ok {
			keepSecrets(d, c)
		}
		d.Defaults()
		for _, p := range validate.Domain(*d, ids) {
			problems = append(problems, validate.Problem{Path: "sites." + d.Host + "." + p.Path, Message: p.Message})
		}
	}
	if len(problems) > 0 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Some settings need fixing", Problems: problems})
		return
	}
	for i := range b.Sites {
		if err := sealRouteSecrets(&b.Sites[i]); err != nil {
			s.fail(w, err)
			return
		}
	}
	summary := strings.TrimSpace(b.Summary)
	if summary == "" {
		summary = fmt.Sprintf("Changed %d sites", len(b.Sites))
	}
	saved, err := s.Store.ApplyChangeset(r.Context(), b.Services, b.Sites, author(r), summary)
	if err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Reload(r.Context()); err != nil {
		s.fail(w, err)
		return
	}
	s.record(r, summary)
	out := make([]config.Domain, len(saved))
	for i, d := range saved {
		out[i] = public(d)
	}
	reply(w, 200, map[string]any{"sites": out, "services": b.Services})
}

/* ---------------- backup and restore ---------------- */

// backup hands out the whole edge as one file. Password and key hashes stay on the edge:
// restoring keeps the ones already here, and logins that only exist in the file need new ones.
func (s *Server) backup(w http.ResponseWriter, r *http.Request) {
	st, err := s.Store.State(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	b := config.Backup{Format: config.BackupFormat, CreatedAt: time.Now().UTC(), State: publicState(st)}
	name := "ayana-backup-" + b.CreatedAt.Format("2006-01-02-1504") + ".json"
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Content-Type", "application/json")
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(b)
}

// restore checks a backup and, unless ?dry_run=1, makes the edge match it. The dry run
// returns what would change so the dashboard can show it before anything happens.
func (s *Server) restore(w http.ResponseWriter, r *http.Request) {
	var b config.Backup
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20))
	if err := dec.Decode(&b); err != nil {
		reply(w, http.StatusBadRequest, apiError{Error: "This is not an Ayana backup file: " + err.Error()})
		return
	}
	if b.Format != config.BackupFormat {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "This is not an Ayana backup file (format " + strconv.Quote(b.Format) + ")"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, err := s.Store.State(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	st, problems := s.prepare(b.State, cur)
	if len(problems) > 0 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "The backup has settings this edge cannot use", Problems: problems})
		return
	}
	if r.URL.Query().Get("dry_run") == "1" {
		reply(w, 200, map[string]any{"changes": diffState(cur, st), "sites": len(st.Sites), "services": len(st.Services)})
		return
	}
	s.replace(w, r, st, "Restored backup from "+b.CreatedAt.Format("2 Jan 2006 15:04"))
}

// prepare fills defaults, keeps the secrets already on the edge and validates a whole state.
func (s *Server) prepare(st config.EdgeState, cur config.EdgeState) (config.EdgeState, []validate.Problem) {
	var problems []validate.Problem
	ids := map[string]bool{}
	names := map[string]bool{}
	for i := range st.Services {
		x := &st.Services[i]
		if x.ID == "" {
			x.ID = randomID("svc_", 6)
		}
		x.Defaults()
		for _, p := range validate.Service(*x) {
			problems = append(problems, validate.Problem{Path: "services." + x.Name + "." + p.Path, Message: p.Message})
		}
		if names[x.Name] {
			problems = append(problems, validate.Problem{Path: "services." + x.Name, Message: "Two services share this name"})
		}
		names[x.Name], ids[x.ID] = true, true
	}
	curSites := map[string]config.Domain{}
	for _, d := range cur.Sites {
		curSites[d.ID] = d
	}
	hosts := map[string]bool{}
	for i := range st.Sites {
		d := &st.Sites[i]
		d.Host = strings.ToLower(strings.TrimSpace(d.Host))
		if d.ID == "" {
			d.ID = slug(d.Host)
		}
		if c, ok := curSites[d.ID]; ok {
			keepSecrets(d, c)
			d.Version = c.Version // so an unchanged site compares equal and keeps its version
		}
		d.Defaults()
		for _, p := range validate.Domain(*d, ids) {
			problems = append(problems, validate.Problem{Path: "sites." + d.Host + "." + p.Path, Message: p.Message})
		}
		if hosts[d.Host] {
			problems = append(problems, validate.Problem{Path: "sites." + d.Host, Message: "Two sites share this address"})
		}
		hosts[d.Host] = true
		if err := sealRouteSecrets(d); err != nil {
			problems = append(problems, validate.Problem{Path: "sites." + d.Host, Message: err.Error()})
		}
	}
	if st.Sites == nil {
		st.Sites = []config.Domain{}
	}
	if st.Services == nil {
		st.Services = []config.Service{}
	}
	return st, problems
}
