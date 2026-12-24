package api

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"ayana/internal/controlplane/validate"
	"ayana/internal/dataplane/auth"
	"ayana/internal/dataplane/ingress"
	"ayana/internal/dataplane/router"
	"ayana/internal/dataplane/upstream"
	"ayana/internal/files"
	"ayana/internal/store"
	"ayana/internal/telemetry"
	"ayana/internal/tunnel"
	"ayana/internal/webui"
	"ayana/pkg/config"
)

// Server is the control plane: the dashboard's API. Every change is validated, stored as
// a snapshot, then swapped into the router in memory.
type Server struct {
	Files   *files.Store // the file manager's store; nil when it could not be opened
	Store   *store.Store
	Router  *router.Router
	Pool    *upstream.Pool
	Hub     *telemetry.Hub
	Token   string           // when set, every request needs "Authorization: Bearer <token>"
	Origins []string         // browser origins allowed to call the API (the dashboard)
	Trusted []string         // proxies whose forwarding headers the router believes (cloudflared)
	Ingress *ingress.Ingress // Caddy in front for HTTPS; nil when Ayana serves plain HTTP
	Tunnels *tunnel.Hub      // developers' machines linked with ayana-cli (replay.go lists them)
	Info    SystemInfo       // how this edge was started, for /v1/system (system.go)
	Log     *slog.Logger

	mu     sync.Mutex // one config change at a time
	tlsMu  sync.Mutex
	tlsErr string // why the last TLS settings could not be loaded
}

// Reload loads every domain and service, swaps them into the router and, with HTTPS on,
// hands certificate settings to Caddy (which reloads only if those changed).
func (s *Server) Reload(ctx context.Context) error {
	ds, err := s.Store.ListDomains(ctx)
	if err != nil {
		return err
	}
	svcs, err := s.Store.ListServices(ctx)
	if err != nil {
		return err
	}
	s.Router.Swap(ds, svcs)
	if s.Ingress != nil {
		msg := ""
		if err := s.Ingress.Apply(ds); err != nil {
			msg = err.Error()
			s.Log.Error("tls settings not loaded", "err", err)
		}
		s.tlsMu.Lock()
		s.tlsErr = msg
		s.tlsMu.Unlock()
	}
	return nil
}

// MoveChecksIntoSteps stores, once, every site saved while its checks (rate limit, countries,
// firewall, login, cache, clean errors) or its HTTPS were not steps yet, with them as steps in
// front of its router (config.Domain.AsSteps), as the site's next version. The edge already
// runs such a site that way; this makes it so on disk and in the history too. Call it at
// start-up, before Reload.
func (s *Server) MoveChecksIntoSteps(ctx context.Context) error {
	ds, err := s.Store.ListDomains(ctx)
	if err != nil {
		return err
	}
	for _, d := range ds {
		p := d.Pipeline
		move := !p.TLS.AsStep || p.RateLimit.Enabled || p.GeoIP.Enabled || p.WAF.Enabled || p.Auth.Enabled || p.Cache.Enabled || p.Sanitizer.Enabled
		d = withSteps(d)
		drop := d.DropAutoHTTPS()
		if !move && !drop {
			continue
		}
		summary := "HTTPS and site checks are steps now: moved in front of the routes"
		if drop {
			summary = "Took off the HTTPS step from a site that has no certificate here"
		}
		if _, err := s.Store.ApplyDomain(ctx, d, "ayana", summary); err != nil {
			return err
		}
		if s.Log != nil {
			s.Log.Info("site steps updated", "domain", d.Host, "change", summary)
		}
	}
	return nil
}

// certificates reports every site's certificate.
func (s *Server) certificates(w http.ResponseWriter, r *http.Request) {
	ds, err := s.Store.ListDomains(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	s.tlsMu.Lock()
	tlsErr := s.tlsErr
	s.tlsMu.Unlock()
	reply(w, 200, map[string]any{"https": s.Ingress != nil, "error": tlsErr, "certificates": s.Ingress.Certificates(ds)})
}

// renewCertificate gets a site a new certificate now, without waiting for it to be due.
func (s *Server) renewCertificate(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.Store.GetDomain(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	if s.Ingress == nil {
		reply(w, http.StatusConflict, apiError{Error: "HTTPS is off; start Ayana with -https"})
		return
	}
	ds, err := s.Store.ListDomains(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	// A browser that goes away must not stop a renewal halfway.
	switch err := s.Ingress.Renew(context.WithoutCancel(r.Context()), ds, id); {
	case errors.Is(err, ingress.ErrNothingToRenew):
		reply(w, http.StatusUnprocessableEntity, apiError{Error: err.Error()})
	case errors.Is(err, ingress.ErrRenewing):
		reply(w, http.StatusConflict, apiError{Error: err.Error()})
	case err != nil:
		s.Log.Warn("certificate renewal failed", "site", id, "err", err)
		reply(w, http.StatusBadGateway, apiError{Error: err.Error()})
	default:
		s.Log.Info("certificate renewed", "site", id, "by", author(r))
		s.certificates(w, r)
	}
}

// localCA hands out the root of Ayana's own CA, to trust its internal certificates.
func (s *Server) localCA(w http.ResponseWriter, r *http.Request) {
	if s.Ingress == nil {
		reply(w, http.StatusNotFound, apiError{Error: "HTTPS is off; start Ayana with -https"})
		return
	}
	b, err := s.Ingress.LocalCA()
	if err != nil {
		reply(w, http.StatusNotFound, apiError{Error: err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="ayana-local-ca.crt"`)
	_, _ = w.Write(b)
}

func (s *Server) Handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /v1/health", func(w http.ResponseWriter, r *http.Request) { reply(w, 200, map[string]string{"status": "ok"}) })

	m.HandleFunc("GET /v1/domains", s.listDomains)
	m.HandleFunc("POST /v1/domains", s.createDomain)
	m.HandleFunc("GET /v1/domains/{id}", s.getDomain)
	m.HandleFunc("PUT /v1/domains/{id}", s.applyDomain)
	m.HandleFunc("DELETE /v1/domains/{id}", s.deleteDomain)
	m.HandleFunc("GET /v1/domains/{id}/snapshots", s.listSnapshots)
	m.HandleFunc("POST /v1/domains/{id}/snapshots/{version}/rollback", s.rollback)
	m.HandleFunc("GET /v1/domains/{id}/requests", s.domainRequests)
	m.HandleFunc("GET /v1/domains/{id}/edges", s.edgeStats)
	m.HandleFunc("GET /v1/domains/{id}/edges/{edge}/requests", s.edgeRequests)
	m.HandleFunc("POST /v1/domains/{id}/trace", s.trace)
	m.HandleFunc("GET /v1/history/traffic", s.trafficHistory)
	m.HandleFunc("POST /v1/domains/{id}/api-keys", s.createAPIKey)
	m.HandleFunc("POST /v1/domains/{id}/users", s.createUser)
	m.HandleFunc("GET /v1/domains/{id}/waf/events", s.wafEvents)
	m.HandleFunc("POST /v1/domains/{id}/waf/exclusions", s.addExclusion)
	m.HandleFunc("GET /v1/domains/{id}/cache", s.cacheStats)
	m.HandleFunc("POST /v1/domains/{id}/cache/purge", s.purgeCache)
	m.HandleFunc("POST /v1/domains/{id}/steps/{node}/link", s.signLink)
	m.HandleFunc("GET /v1/domains/{id}/steps/{node}/tap", s.tapped)
	m.HandleFunc("POST /v1/domains/{id}/steps/{node}/tap", s.startTap)
	m.HandleFunc("DELETE /v1/domains/{id}/steps/{node}/tap", s.stopTap)
	m.HandleFunc("POST /v1/domains/{id}/steps/{node}/alert-test", s.testAlert)
	m.HandleFunc("GET /v1/domains/{id}/steps/{node}/canary", s.canary)
	m.HandleFunc("POST /v1/domains/{id}/steps/{node}/canary", s.canary)
	m.HandleFunc("GET /v1/domains/{id}/bans", s.bans)
	m.HandleFunc("DELETE /v1/domains/{id}/bans/{node}", s.unban)
	m.HandleFunc("GET /v1/requests/{ray}", s.getRequest)
	m.HandleFunc("GET /v1/ui/{key}", s.getUI)
	m.HandleFunc("PUT /v1/ui/{key}", s.putUI)

	m.HandleFunc("GET /v1/services", s.listServices)
	m.HandleFunc("POST /v1/services", s.createService)
	m.HandleFunc("PUT /v1/services/{id}", s.updateService)
	m.HandleFunc("DELETE /v1/services/{id}", s.deleteService)
	m.HandleFunc("POST /v1/services/test", s.testService)

	m.HandleFunc("GET /v1/diagnostics", s.diagnostics)
	m.HandleFunc("GET /v1/certificates", s.certificates)
	m.HandleFunc("POST /v1/domains/{id}/certificate/renew", s.renewCertificate)
	m.HandleFunc("GET /v1/tls/local-ca", s.localCA)

	m.HandleFunc("GET /v1/edge/snapshots", s.listEdgeSnapshots)
	m.HandleFunc("GET /v1/edge/snapshots/{id}", s.getEdgeSnapshot)
	m.HandleFunc("POST /v1/edge/snapshots/{id}/rollback", s.rollbackEdge)
	m.HandleFunc("POST /v1/edge/snapshots", s.takeSnapshot)
	m.HandleFunc("POST /v1/changeset", s.changeset)
	m.HandleFunc("GET /v1/backup", s.backup)
	m.HandleFunc("POST /v1/restore", s.restore)

	s.accountRoutes(m) // sign-in, profile and users: accounts.go
	s.fileRoutes(m)    // the file manager: files.go
	m.HandleFunc("POST /v1/requests/{ray}/replay", s.replay)
	m.HandleFunc("GET /v1/tunnels", s.tunnels)
	m.HandleFunc("DELETE /v1/tunnels/{id}", s.closeTunnel)
	m.HandleFunc("GET /v1/system", s.system)
	m.HandleFunc("POST /v1/dns/check", s.dnsCheck)

	m.HandleFunc("GET /v1/ws", s.stream)
	api := s.cors(s.auth(m))
	// Everything outside /v1 is the dashboard, built into the binary. It is plain files, and it
	// signs people in itself, so it needs no account to load.
	ui := webui.Handler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1" || strings.HasPrefix(r.URL.Path, "/v1/") {
			api.ServeHTTP(w, r)
			return
		}
		ui.ServeHTTP(w, r)
	})
}

// StartTimeline records the edge as it is at start-up when the timeline is still empty, so
// the first change already has something to roll back to.
func (s *Server) StartTimeline(ctx context.Context) error {
	snaps, err := s.Store.ListEdgeSnapshots(ctx, 1)
	if err != nil || len(snaps) > 0 {
		return err
	}
	_, err = s.Store.SnapshotEdge(ctx, "ayana", "Edge when Ayana first started")
	return err
}

// record adds the edge as it is now to the timeline. Callers hold s.mu.
func (s *Server) record(r *http.Request, summary string) {
	if _, err := s.Store.SnapshotEdge(r.Context(), author(r), summary); err != nil {
		s.Log.Error("edge snapshot", "err", err)
	}
}

/* ---------------- middleware and helpers ---------------- */

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" {
			for _, allowed := range s.Origins {
				if o == allowed {
					h := w.Header()
					h.Set("Access-Control-Allow-Origin", o)
					h.Set("Vary", "Origin")
					h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Ayana-Author")
					h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
					break
				}
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// auth lets a request in with the master key (AYANA_TOKEN), a person's session or personal
// token (accounts.go), or without anything while nobody has set up an account yet.
func (s *Server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/health" || strings.HasPrefix(r.URL.Path, "/v1/auth/") {
			next.ServeHTTP(w, r)
			return
		}
		if got := bearer(r); s.Token != "" && subtle.ConstantTimeCompare([]byte(got), []byte(s.Token)) == 1 {
			next.ServeHTTP(w, r)
			return
		}
		r, ok := s.authorize(w, r)
		if !ok {
			return
		}
		next.ServeHTTP(w, r)
	})
}

type apiError struct {
	Error    string             `json:"error"`
	Problems []validate.Problem `json:"problems,omitempty"`
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		reply(w, http.StatusNotFound, apiError{Error: "Not found"})
	case errors.Is(err, store.ErrConflict):
		reply(w, http.StatusConflict, apiError{Error: "That name is already taken"})
	default:
		s.Log.Error("api", "err", err)
		reply(w, http.StatusInternalServerError, apiError{Error: "Something went wrong on the edge. Try again."})
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
	if err := dec.Decode(v); err != nil {
		reply(w, http.StatusBadRequest, apiError{Error: "The request body is not valid JSON: " + err.Error()})
		return false
	}
	return true
}

func author(r *http.Request) string {
	// A signed-in person is named on the timeline; scripts may name themselves.
	if c := callerFrom(r); c != nil {
		if c.user.Name != "" {
			return c.user.Name
		}
		return c.user.Email
	}
	if a := r.Header.Get("Ayana-Author"); a != "" {
		return a
	}
	return "admin"
}

func randomID(prefix string, n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

var slugRe = regexp.MustCompile(`[^a-z0-9]+`)

func slug(host string) string {
	if host == config.AnyHost {
		return "other-sites" // "*" alone would leave no id at all
	}
	return strings.Trim(slugRe.ReplaceAllString(strings.ToLower(host), "-"), "-")
}

func (s *Server) serviceIDs(ctx context.Context) (map[string]bool, error) {
	svcs, err := s.Store.ListServices(ctx)
	if err != nil {
		return nil, err
	}
	ids := map[string]bool{}
	for _, x := range svcs {
		ids[x.ID] = true
	}
	return ids, nil
}

/* ---------------- domains ---------------- */

type domainView struct {
	config.Domain
	Stats telemetry.Stats     `json:"stats"`
	WAF   telemetry.WAFCounts `json:"waf"`
}

func (s *Server) view(d config.Domain, stats map[string]telemetry.Stats) domainView {
	return domainView{Domain: public(d), Stats: stats[d.ID], WAF: s.Hub.WAFCounts(d.ID)}
}

func (s *Server) listDomains(w http.ResponseWriter, r *http.Request) {
	ds, err := s.Store.ListDomains(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	stats := s.Hub.DomainStats()
	out := make([]domainView, 0, len(ds))
	for _, d := range ds {
		out = append(out, s.view(d, stats))
	}
	reply(w, 200, out)
}

func (s *Server) getDomain(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, s.view(d, s.Hub.DomainStats()))
}

// wafEvents lists what the firewall flagged on a site, with its counts.
func (s *Server) wafEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.Store.GetDomain(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	out := map[string]any{"events": s.Hub.WAFEvents(id, limit), "counts": s.Hub.WAFCounts(id)}
	if e := s.Router.FirewallErrors()[id]; e != "" {
		out["error"] = e
	}
	reply(w, 200, out)
}

// addExclusion is "Allow for this endpoint only": one rule stops applying below one path,
// stored as the site's next version like any other change.
func (s *Server) addExclusion(w http.ResponseWriter, r *http.Request) {
	var b config.WAFExclusion
	if !decode(w, r, &b) {
		return
	}
	b.RuleID, b.Path = strings.TrimSpace(b.RuleID), strings.TrimSpace(b.Path)
	if i := strings.IndexAny(b.Path, "?#"); i >= 0 {
		b.Path = b.Path[:i]
	}
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	// Every firewall step on the site learns it: the event came from one of them.
	d = withSteps(d)
	found, changed := false, false
	for i, n := range d.Routes.Nodes {
		if n.Kind != config.NodeFirewall || n.WAF == nil {
			continue
		}
		found = true
		if slices.Contains(n.WAF.Exclusions, b) {
			continue
		}
		w := *n.WAF
		w.Exclusions = append(append([]config.WAFExclusion(nil), w.Exclusions...), b)
		d.Routes.Nodes[i].WAF = &w
		changed = true
	}
	if !found {
		reply(w, http.StatusConflict, apiError{Error: "This site has no firewall step"})
		return
	}
	if !changed {
		reply(w, 200, public(d))
		return
	}
	s.save(w, r, d, fmt.Sprintf("Firewall: allowed rule %s on %s", b.RuleID, b.Path), http.StatusOK)
}

// loginStep is the site's first login step of that kind (basic, api_key), for adding people
// and keys from outside the map.
func loginStep(d *config.Domain, kind string) *config.Auth {
	for i, n := range d.Routes.Nodes {
		if n.Kind == config.NodeLogin && n.Auth != nil && (n.Auth.Kind == kind || kind == "basic" && n.Auth.Kind == "") {
			a := *n.Auth
			d.Routes.Nodes[i].Auth = &a
			return &a
		}
	}
	return nil
}

// save validates d, stores it as the next version and swaps the router.
func (s *Server) save(w http.ResponseWriter, r *http.Request, d config.Domain, summary string, status int) {
	d.Defaults()
	ids, err := s.serviceIDs(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	if ps := validate.Domain(d, ids); len(ps) > 0 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Some settings need fixing", Problems: ps})
		return
	}
	if err := sealRouteSecrets(&d); err != nil {
		s.fail(w, err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	saved, err := s.Store.ApplyDomain(r.Context(), d, author(r), summary)
	if err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Reload(r.Context()); err != nil {
		s.fail(w, err)
		return
	}
	s.record(r, saved.Label()+": "+summary)
	s.Log.Info("applied", "domain", saved.Host, "version", saved.Version, "summary", summary)
	reply(w, status, public(saved))
}

func (s *Server) createDomain(w http.ResponseWriter, r *http.Request) {
	var d config.Domain
	if !decode(w, r, &d) {
		return
	}
	d.Host = strings.ToLower(strings.TrimSpace(d.Host))
	sites, err := s.Store.ListDomains(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	taken := map[string]bool{}
	for _, x := range sites {
		taken[x.ID] = true
		if x.Host == d.Host {
			reply(w, http.StatusConflict, apiError{Error: d.Label() + " is already on this edge"})
			return
		}
	}
	// A site keeps its id when its address changes, so the id this address would get may
	// belong to a site that answers elsewhere now: the new one takes the next free one.
	if d.ID == "" {
		base := slug(d.Host)
		d.ID = base
		for n := 2; taken[d.ID]; n++ {
			d.ID = base + "-" + strconv.Itoa(n)
		}
	} else if taken[d.ID] {
		reply(w, http.StatusConflict, apiError{Error: "There is already a site with the id " + d.ID})
		return
	}
	// A new site is just the site: no certificate, and so no HTTPS step, unless one was asked for.
	if d.Cert.Mode == "" {
		d.Cert.Mode = "none"
	}
	s.save(w, r, d, "Added "+d.Label(), http.StatusCreated)
}

type applyBody struct {
	Config  config.Domain `json:"config"`
	Summary string        `json:"summary"`
}

func (s *Server) applyDomain(w http.ResponseWriter, r *http.Request) {
	var b applyBody
	if !decode(w, r, &b) {
		return
	}
	cur, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	b.Config.ID = cur.ID
	// Secrets are never sent back to the dashboard, so keep the stored ones.
	keepSecrets(&b.Config, cur)
	if b.Summary == "" {
		b.Summary = "Updated"
	}
	s.save(w, r, b.Config, b.Summary, http.StatusOK)
}

// stripAuth keeps password and API-key hashes (and anything write-only) on the edge.
func stripAuth(a config.Auth) config.Auth {
	users := make([]config.BasicUser, len(a.Users))
	for i, u := range a.Users {
		users[i] = config.BasicUser{Name: u.Name}
	}
	keys := make([]config.APIKey, len(a.APIKeys))
	for i, k := range a.APIKeys {
		k.Hash, k.Key = "", ""
		keys[i] = k
	}
	a.Users, a.APIKeys = users, keys
	return a
}

// public strips password and API-key hashes before a domain leaves the edge. A site stored
// before its checks became steps is shown with its steps, as the edge runs it.
func public(d config.Domain) config.Domain {
	d = withSteps(d)
	d.Pipeline.Auth = stripAuth(d.Pipeline.Auth)
	// A login step's password hash stays as well; the dashboard learns only that one is set.
	d.Routes.Nodes = publicNodes(d.Routes.Nodes)
	// Certificate secrets stay too; the dashboard only learns that they exist.
	d.Cert.HasKey, d.Cert.HasToken = d.Cert.KeyPEM != "", d.Cert.DNSToken != ""
	d.Cert.KeyPEM, d.Cert.DNSToken = "", ""
	return d
}

// publicNodes copies nodes (and the steps inside conditions) without login secrets.
func publicNodes(ns []config.Node) []config.Node {
	if ns == nil {
		return nil
	}
	out := make([]config.Node, len(ns))
	for i, n := range ns {
		n.HasLogin = n.LoginHash != ""
		n.LoginHash, n.LoginPassword = "", ""
		n.HasSecret = n.Secret != ""
		n.Secret = ""
		if n.Auth != nil {
			for _, u := range n.Auth.Users {
				n.HasLogin = n.HasLogin || u.Hash != ""
			}
			a := stripAuth(*n.Auth)
			n.Auth = &a
		}
		if n.Rules != nil {
			rules := make([]config.Rule, len(n.Rules))
			for j, r := range n.Rules {
				r.Match, r.Steps = publicNodes(r.Match), publicNodes(r.Steps)
				rules[j] = r
			}
			n.Rules = rules
		}
		out[i] = n
	}
	return out
}

// withSteps is d with its site-wide checks and HTTPS moved into steps (config.Domain.AsSteps),
// on copies of its lists so the original is untouched.
func withSteps(d config.Domain) config.Domain {
	// Copies, never nil: the dashboard reads routes as lists (a site with no cables yet is []).
	d.Routes.Nodes = append(make([]config.Node, 0, len(d.Routes.Nodes)), d.Routes.Nodes...)
	d.Routes.Edges = append(make([]config.Edge, 0, len(d.Routes.Edges)), d.Routes.Edges...)
	d.AsSteps()
	return d
}

func keepSecrets(next *config.Domain, cur config.Domain) {
	cur = withSteps(cur) // the steps the dashboard was shown
	// An empty key or token means "keep what is stored"; a new certificate needs its own key.
	if next.Cert.KeyPEM == "" && next.Cert.Mode == "upload" && (next.Cert.CertPEM == "" || next.Cert.CertPEM == cur.Cert.CertPEM) {
		next.Cert.KeyPEM = cur.Cert.KeyPEM
		if next.Cert.CertPEM == "" {
			next.Cert.CertPEM = cur.Cert.CertPEM
		}
	}
	if next.Cert.DNSToken == "" && next.Cert.Mode == "wildcard" {
		next.Cert.DNSToken = cur.Cert.DNSToken
	}
	users := map[string]string{}
	for _, u := range cur.Pipeline.Auth.Users {
		users[u.Name] = u.Hash
	}
	for i, u := range next.Pipeline.Auth.Users {
		if u.Hash == "" {
			next.Pipeline.Auth.Users[i].Hash = users[u.Name]
		}
	}
	keys := map[string]string{}
	for _, k := range cur.Pipeline.Auth.APIKeys {
		keys[k.ID] = k.Hash
	}
	for i, k := range next.Pipeline.Auth.APIKeys {
		if k.Hash == "" {
			next.Pipeline.Auth.APIKeys[i].Hash = keys[k.ID]
		}
	}
	// A step sent back without a new key keeps the one it has.
	stored := map[string]string{}
	config.EachNode(cur.Routes.Nodes, func(n *config.Node) {
		if n.Secret != "" {
			stored[n.ID] = n.Secret
		}
	})
	config.EachNode(next.Routes.Nodes, func(n *config.Node) {
		if n.Secret == "" {
			n.Secret = stored[n.ID]
		}
		n.HasSecret = n.Secret != ""
	})

	// A login step sent back without a new password keeps its hash, while its user is the same.
	// Steps inside conditions too.
	logins := map[string]config.Node{}
	config.EachNode(cur.Routes.Nodes, func(n *config.Node) {
		if n.Kind == config.NodeLogin {
			logins[n.ID] = *n
		}
	})
	config.EachNode(next.Routes.Nodes, func(at *config.Node) {
		n := *at
		c, ok := logins[n.ID]
		if !ok || n.Kind != config.NodeLogin {
			return
		}
		if n.LoginPassword == "" && n.LoginHash == "" && n.LoginUser == c.LoginUser {
			at.LoginHash = c.LoginHash
		}
		// People and keys sent back without a new password or key keep what is stored.
		if n.Auth != nil && c.Auth != nil {
			a := *n.Auth
			users := map[string]string{}
			for _, u := range c.Auth.Users {
				users[u.Name] = u.Hash
			}
			a.Users = append([]config.BasicUser(nil), a.Users...)
			for j, u := range a.Users {
				if u.Hash == "" && u.Password == "" {
					a.Users[j].Hash = users[u.Name]
				}
			}
			keys := map[string]string{}
			for _, k := range c.Auth.APIKeys {
				keys[k.ID] = k.Hash
			}
			a.APIKeys = append([]config.APIKey(nil), a.APIKeys...)
			for j, k := range a.APIKeys {
				if k.Hash == "" && k.Key == "" {
					a.APIKeys[j].Hash = keys[k.ID]
				}
			}
			at.Auth = &a
		}
	})
}

// sealRouteSecrets turns a login step's new password into a bcrypt hash; the password itself
// is never stored. Call it after keepSecrets and validation.
func sealRouteSecrets(d *config.Domain) error {
	var failed error
	config.EachNode(d.Routes.Nodes, func(at *config.Node) {
		if err := seal(at); err != nil && failed == nil {
			failed = err
		}
	})
	return failed
}

// seal hashes one step's new password and keys (write-only fields).
func seal(at *config.Node) error {
	{
		n := *at
		n.HasLogin = false
		if n.LoginPassword != "" {
			h, err := auth.HashPassword(n.LoginPassword)
			if err != nil {
				return err
			}
			n.LoginHash, n.LoginPassword = h, ""
		}
		if n.Auth != nil {
			a := *n.Auth
			a.Users = append([]config.BasicUser(nil), a.Users...)
			for j, u := range a.Users {
				if u.Password != "" {
					h, err := auth.HashPassword(u.Password)
					if err != nil {
						return err
					}
					a.Users[j].Hash, a.Users[j].Password = h, ""
				}
			}
			a.APIKeys = append([]config.APIKey(nil), a.APIKeys...)
			for j, k := range a.APIKeys {
				if k.Key != "" {
					a.APIKeys[j].Hash, a.APIKeys[j].Key = auth.HashKey(k.Key), ""
					if a.APIKeys[j].Prefix == "" {
						a.APIKeys[j].Prefix = k.Key[:min(8, len(k.Key))]
					}
					if a.APIKeys[j].Created.IsZero() {
						a.APIKeys[j].Created = time.Now().UTC()
					}
				}
			}
			n.Auth = &a
		}
		*at = n
	}
	return nil
}

func (s *Server) deleteDomain(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Store.DeleteDomain(r.Context(), d.ID); err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Reload(r.Context()); err != nil {
		s.fail(w, err)
		return
	}
	s.record(r, "Removed site "+d.Label())
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) listSnapshots(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	snaps, err := s.Store.ListSnapshots(r.Context(), r.PathValue("id"), limit)
	if err != nil {
		s.fail(w, err)
		return
	}
	for i := range snaps {
		snaps[i].Config = public(snaps[i].Config)
	}
	reply(w, 200, snaps)
}

func (s *Server) rollback(w http.ResponseWriter, r *http.Request) {
	v, err := strconv.Atoi(r.PathValue("version"))
	if err != nil {
		reply(w, http.StatusBadRequest, apiError{Error: "Version must be a number"})
		return
	}
	snap, err := s.Store.GetSnapshot(r.Context(), r.PathValue("id"), v)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.save(w, r, snap.Config, fmt.Sprintf("Rolled back to v%d", v), http.StatusOK)
}

func (s *Server) domainRequests(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	reply(w, 200, s.Hub.Recent(r.PathValue("id"), limit))
}

func (s *Server) edgeStats(w http.ResponseWriter, r *http.Request) {
	reply(w, 200, s.Hub.EdgeStats(r.PathValue("id")))
}

func (s *Server) getRequest(w http.ResponseWriter, r *http.Request) {
	rec, ok := s.Hub.Find(r.PathValue("ray"))
	if !ok {
		reply(w, http.StatusNotFound, apiError{Error: "That request has left the buffer"})
		return
	}
	reply(w, 200, rec)
}

// createAPIKey makes a key for the domain's login wall. The key is returned once; only its
// hash is stored.
func (s *Server) createAPIKey(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Label string `json:"label"`
	}
	if !decode(w, r, &b) {
		return
	}
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	key := randomID("ayk_", 20)
	label := strings.TrimSpace(b.Label)
	if label == "" {
		label = "Unnamed key"
	}
	d = withSteps(d)
	a := loginStep(&d, "api_key")
	if a == nil {
		reply(w, http.StatusConflict, apiError{Error: "This site has no login step that takes API keys"})
		return
	}
	a.APIKeys = append(append([]config.APIKey(nil), a.APIKeys...), config.APIKey{ID: randomID("", 4), Label: label, Prefix: key[:8], Hash: auth.HashKey(key), Created: time.Now().UTC()})
	s.mu.Lock()
	saved, err := s.Store.ApplyDomain(r.Context(), d, author(r), "Created key "+label)
	if err == nil {
		err = s.Reload(r.Context())
	}
	if err == nil {
		s.record(r, saved.Host+": Created key "+label)
	}
	s.mu.Unlock()
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, http.StatusCreated, map[string]any{"key": key, "domain": public(saved)})
}

// createUser adds a person to the password login wall; the password is bcrypt-hashed here.
func (s *Server) createUser(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if !decode(w, r, &b) {
		return
	}
	if len(b.Password) < 10 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Passwords need at least 10 characters"})
		return
	}
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	d = withSteps(d)
	a := loginStep(&d, "basic")
	if a == nil {
		reply(w, http.StatusConflict, apiError{Error: "This site has no login step for people with passwords"})
		return
	}
	for _, u := range a.Users {
		if u.Name == b.Name {
			reply(w, http.StatusConflict, apiError{Error: b.Name + " already exists"})
			return
		}
	}
	hash, err := auth.HashPassword(b.Password)
	if err != nil {
		s.fail(w, err)
		return
	}
	a.Users = append(append([]config.BasicUser(nil), a.Users...), config.BasicUser{Name: b.Name, Hash: hash})
	s.save(w, r, d, "Added login "+b.Name, http.StatusCreated)
}

/* ---------------- services ---------------- */

type serviceView struct {
	config.Service
	Health      string   `json:"health"`
	BreakerOpen bool     `json:"breaker_open"`
	InFlight    int64    `json:"in_flight"`
	UsedBy      []string `json:"used_by"`
	// What it did over the last minute (nothing sent: it has not answered lately).
	RPS      float64   `json:"rps"`
	P95Ms    float64   `json:"p95_ms"`
	ErrorPct float64   `json:"error_pct"`
	Series   []float64 `json:"series"`
}

func (s *Server) usedBy(ctx context.Context) (map[string][]string, error) {
	ds, err := s.Store.ListDomains(ctx)
	if err != nil {
		return nil, err
	}
	out := map[string][]string{}
	for _, d := range ds {
		for _, n := range d.Routes.Nodes {
			if n.ServiceID != "" {
				out[n.ServiceID] = append(out[n.ServiceID], d.ID)
			}
		}
	}
	return out, nil
}

func (s *Server) listServices(w http.ResponseWriter, r *http.Request) {
	svcs, err := s.Store.ListServices(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	used, err := s.usedBy(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	now := time.Now()
	stats := map[string]telemetry.Stats{}
	if s.Hub != nil {
		stats = s.Hub.ServiceStats()
	}
	out := make([]serviceView, 0, len(svcs))
	for _, x := range svcs {
		v := serviceView{Service: x, Health: "unknown", UsedBy: used[x.ID], Series: []float64{}}
		if v.UsedBy == nil {
			v.UsedBy = []string{}
		}
		if st, ok := stats[x.ID]; ok {
			v.RPS, v.P95Ms, v.ErrorPct, v.Series = st.RPS, st.P95Ms, st.ErrorPct, st.Series
		}
		if t := s.Pool.Get(x.ID); t != nil {
			v.Health, v.BreakerOpen, v.InFlight = t.Health().String(), t.BreakerOpen(now), t.InFlight()
		}
		out = append(out, v)
	}
	reply(w, 200, out)
}

func (s *Server) putService(w http.ResponseWriter, r *http.Request, x config.Service, status int) {
	x.Defaults()
	if ps := validate.Service(x); len(ps) > 0 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Some settings need fixing", Problems: ps})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	saved, err := s.Store.PutService(r.Context(), x)
	if err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Reload(r.Context()); err != nil {
		s.fail(w, err)
		return
	}
	if status == http.StatusCreated {
		s.record(r, "Added service "+saved.Name)
	} else {
		s.record(r, "Changed service "+saved.Name)
	}
	reply(w, status, saved)
}

func (s *Server) createService(w http.ResponseWriter, r *http.Request) {
	var x config.Service
	if !decode(w, r, &x) {
		return
	}
	x.ID = randomID("svc_", 6)
	s.putService(w, r, x, http.StatusCreated)
}

func (s *Server) updateService(w http.ResponseWriter, r *http.Request) {
	var x config.Service
	if !decode(w, r, &x) {
		return
	}
	if _, err := s.Store.GetService(r.Context(), r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	x.ID = r.PathValue("id")
	s.putService(w, r, x, http.StatusOK)
}

func (s *Server) deleteService(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	used, err := s.usedBy(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	if len(used[id]) > 0 {
		reply(w, http.StatusConflict, apiError{Error: "Still used by " + strings.Join(used[id], ", ") + ". Remove it from those routes first."})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	svc, err := s.Store.GetService(r.Context(), id)
	if err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Store.DeleteService(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	if err := s.Reload(r.Context()); err != nil {
		s.fail(w, err)
		return
	}
	s.record(r, "Removed service "+svc.Name)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) testService(w http.ResponseWriter, r *http.Request) {
	var b struct {
		URL           string `json:"url"`
		HealthPath    string `json:"health_path"`
		TimeoutS      int    `json:"timeout_s"`
		SkipTLSVerify bool   `json:"skip_tls_verify"`
		TCP           bool   `json:"health_tcp"`
	}
	if !decode(w, r, &b) {
		return
	}
	if b.TimeoutS <= 0 {
		b.TimeoutS = 3
	}
	// "localhost:9876" means http://localhost:9876, as it does everywhere else in Ayana.
	if b.URL = config.HTTPAddress(strings.TrimSpace(b.URL)); !strings.Contains(b.URL, "://") {
		b.URL = "http://" + b.URL
	}
	if b.TCP {
		// Port only: nothing is sent, so there is no status, only whether it connected.
		u, perr := url.Parse(b.URL)
		if perr != nil || u.Hostname() == "" {
			reply(w, 200, map[string]any{"ok": false, "status": 0, "ms": 0, "tcp": true, "error": "invalid address"})
			return
		}
		took, err := upstream.ProbeTCP(r.Context(), u, time.Duration(b.TimeoutS)*time.Second)
		res := map[string]any{"ok": err == nil, "status": 0, "ms": took.Milliseconds(), "tcp": true}
		if err != nil {
			res["error"] = err.Error()
		}
		reply(w, 200, res)
		return
	}
	if b.HealthPath == "" {
		b.HealthPath = "/"
	}
	// Carry this edge's loop mark: if the address leads back to this same edge (ayana:80, its
	// own domain), it answers 508 at once, and the dashboard says so instead of "reachable".
	h := http.Header{}
	if s.Router != nil {
		k, v := s.Router.LoopProbe()
		h.Set(k, v)
	}
	status, took, err := upstream.Probe(r.Context(), b.URL, b.HealthPath, time.Duration(b.TimeoutS)*time.Second, b.SkipTLSVerify, h)
	res := map[string]any{"ok": err == nil && status >= 200 && status < 400, "status": status, "ms": took.Milliseconds()}
	if err != nil {
		res["error"] = err.Error()
	}
	if status == http.StatusLoopDetected {
		res["self"] = true
	}
	reply(w, 200, res)
}

/* ---------------- live stream ---------------- */

type event struct {
	Type    string                     `json:"type"` // stats | request
	Domains map[string]telemetry.Stats `json:"domains,omitempty"`
	Request *telemetry.Record          `json:"request,omitempty"`
}

// stream pushes domain stats every 2 seconds and every finished request as it happens.
func (s *Server) stream(w http.ResponseWriter, r *http.Request) {
	// No Origin check. It guards sockets that ride on cookies; this one only opens with a
	// session or API token in the URL (auth() ran before us), which another site can't have.
	// And the dashboard's own address is not knowable here: in Docker the dashboard relays
	// /edge-api from whatever domain it is given, so a list of allowed origins would refuse it.
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer c.CloseNow()
	ctx := c.CloseRead(r.Context())
	domain := r.URL.Query().Get("domain")

	recs, cancel := s.Hub.Subscribe()
	defer cancel()
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()

	send := func(e event) bool {
		wctx, done := context.WithTimeout(ctx, 5*time.Second)
		defer done()
		return wsjson.Write(wctx, c, e) == nil
	}
	if !send(event{Type: "stats", Domains: s.Hub.DomainStats()}) {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if !send(event{Type: "stats", Domains: s.Hub.DomainStats()}) {
				return
			}
		case rec := <-recs:
			if domain != "" && rec.DomainID != domain {
				continue
			}
			if !send(event{Type: "request", Request: &rec}) {
				return
			}
		}
	}
}
