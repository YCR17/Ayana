package ingress

import (
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyevents"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
	"github.com/caddyserver/certmagic"

	// Caddy apps and modules the generated config uses.
	_ "github.com/caddy-dns/cloudflare"
	_ "github.com/caddyserver/caddy/v2/modules/caddypki"
	_ "github.com/caddyserver/caddy/v2/modules/caddytls"
	_ "github.com/caddyserver/caddy/v2/modules/filestorage"

	"ayana/pkg/config"
)

// The router every Caddy server hands requests to. Caddy builds its modules from JSON, so
// the live handler is reached through this pointer rather than passed in.
var current atomic.Pointer[http.Handler]

// handler is the Caddy module "http.handlers.ayana": the whole data plane behind TLS.
type handler struct{}

func (handler) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{ID: "http.handlers.ayana", New: func() caddy.Module { return new(handler) }}
}

func (handler) ServeHTTP(w http.ResponseWriter, r *http.Request, _ caddyhttp.Handler) error {
	if h := current.Load(); h != nil {
		(*h).ServeHTTP(w, r)
		return nil
	}
	w.WriteHeader(http.StatusServiceUnavailable)
	return nil
}

// certEvents is the Caddy module "events.handlers.ayana_certs": it remembers the last
// result of every certificate attempt, so the dashboard can say why one is missing.
type certEvents struct{}

func (certEvents) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{ID: "events.handlers.ayana_certs", New: func() caddy.Module { return new(certEvents) }}
}

var attempts sync.Map // name → error string ("" after success)

func (certEvents) Handle(_ context.Context, e caddy.Event) error {
	name, _ := e.Data["identifier"].(string)
	if name == "" {
		return nil
	}
	switch e.Name() {
	case "cert_failed":
		msg := "could not get a certificate"
		if err, ok := e.Data["error"].(error); ok && err != nil {
			msg = err.Error()
		}
		attempts.Store(name, msg)
	case "cert_obtained":
		attempts.Store(name, "")
	}
	return nil
}

func init() {
	caddy.RegisterModule(handler{})
	caddy.RegisterModule(certEvents{})
}

var (
	_ caddyhttp.MiddlewareHandler = (*handler)(nil)
	_ caddyevents.Handler         = (*certEvents)(nil)
)

// Config is where Ayana listens and keeps certificates.
type Config struct {
	HTTPAddr  string // plain HTTP: ACME challenges, tunnels, redirects to HTTPS
	HTTPSAddr string // HTTPS and HTTP/3
	DataDir   string // certificates, account keys, the local CA
	Email     string // ACME account email; also enables ZeroSSL as a second CA
	Log       *slog.Logger
}

// Ingress runs Caddy in front of the router. Only certificate settings reach Caddy; routes
// stay in the router, so a route change never reloads TLS.
type Ingress struct {
	cfg      Config
	mu       sync.Mutex
	key      string // hash of the TLS settings Caddy runs with
	running  bool
	renewing atomic.Bool // one renewal asked for by hand at a time
}

// New prepares the ingress; Apply starts it.
func New(cfg Config, h http.Handler) *Ingress {
	current.Store(&h)
	return &Ingress{cfg: cfg}
}

// Apply gives Caddy the certificate settings of these sites. It (re)loads Caddy only when
// those settings changed since the last call.
func (in *Ingress) Apply(sites []config.Domain) error {
	doc, key, err := in.document(sites)
	if err != nil {
		return err
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	if in.running && key == in.key {
		return nil
	}
	if err := caddy.Load(doc, false); err != nil {
		return fmt.Errorf("caddy: %w", err)
	}
	in.running, in.key = true, key
	in.cfg.Log.Info("tls settings loaded", "https", in.cfg.HTTPSAddr, "http", in.cfg.HTTPAddr)
	return nil
}

// Running reports whether Caddy is serving.
func (in *Ingress) Running() bool {
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.running
}

// Stop shuts Caddy down, letting open requests finish.
func (in *Ingress) Stop() error {
	in.mu.Lock()
	defer in.mu.Unlock()
	if !in.running {
		return nil
	}
	in.running = false
	return caddy.Stop()
}

// HTTPSPort is the port visitors use for HTTPS, "" for 443.
func (in *Ingress) HTTPSPort() string {
	_, p, _ := net.SplitHostPort(in.cfg.HTTPSAddr)
	if p == "443" {
		return ""
	}
	return p
}

/* ---------------- the Caddy document ---------------- */

type obj = map[string]any

// names are the certificate names of a site: its addresses without ports.
func names(d config.Domain) []string {
	seen := map[string]bool{}
	var out []string
	for _, a := range append([]string{d.Host}, d.Aliases...) {
		n := strings.ToLower(config.HostName(a))
		if n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	return out
}

func (in *Ingress) acme(extra obj) []any {
	le := obj{"module": "acme"}
	if in.cfg.Email != "" {
		le["email"] = in.cfg.Email
	}
	for k, v := range extra {
		le[k] = v
	}
	issuers := []any{le}
	if in.cfg.Email != "" {
		zs := obj{"module": "acme", "ca": "https://acme.zerossl.com/v2/DV90", "email": in.cfg.Email}
		for k, v := range extra {
			zs[k] = v
		}
		issuers = append(issuers, zs)
	}
	return issuers
}

// document builds Caddy's JSON config and a key that changes only with TLS settings.
func (in *Ingress) document(sites []config.Domain) ([]byte, string, error) {
	httpPort, err := port(in.cfg.HTTPAddr)
	if err != nil {
		return nil, "", fmt.Errorf("http address: %w", err)
	}
	httpsPort, err := port(in.cfg.HTTPSAddr)
	if err != nil {
		return nil, "", fmt.Errorf("https address: %w", err)
	}

	sort.Slice(sites, func(i, j int) bool { return sites[i].ID < sites[j].ID })
	var policies, loads []any
	var automate []string
	var strict []string // names that ask for TLS 1.3 only
	local := []string{}
	for _, d := range sites {
		if d.CatchAll() {
			continue // no name to get a certificate for
		}
		ns := names(d)
		mode := d.CertMode()
		if d.Pipeline.TLS.MinVersion == "1.3" && mode != "none" {
			strict = append(strict, ns...)
		}
		switch mode {
		case "auto":
			var public []string
			for _, n := range ns {
				if config.PublicName(n) {
					public = append(public, n)
				} else {
					local = append(local, n)
				}
			}
			if len(public) > 0 {
				policies = append(policies, obj{"subjects": public, "issuers": in.acme(nil)})
				automate = append(automate, public...)
			}
		case "internal":
			local = append(local, ns...)
		case "wildcard":
			dns := obj{"dns": obj{"provider": obj{"name": "cloudflare", "api_token": d.Cert.DNSToken}}}
			policies = append(policies, obj{"subjects": ns, "issuers": in.acme(obj{"challenges": dns})})
			automate = append(automate, ns...)
		case "upload":
			loads = append(loads, obj{"certificate": d.Cert.CertPEM, "key": d.Cert.KeyPEM, "tags": []string{"site:" + d.ID}})
		}
	}
	if len(local) > 0 {
		policies = append(policies, obj{"subjects": local, "issuers": []any{obj{"module": "internal"}}})
		automate = append(automate, local...)
	}

	certs := obj{}
	if len(automate) > 0 {
		certs["automate"] = automate
	}
	if len(loads) > 0 {
		certs["load_pem"] = loads
	}
	tlsApp := obj{"certificates": certs}
	if len(policies) > 0 {
		tlsApp["automation"] = obj{"policies": policies}
	}

	conn := []any{}
	// Sites with a client-certificate step ask the browser for one; the step checks it. Their
	// policies come first: the first that matches a name is the one used.
	var ask13, ask []string
	for _, d := range sites {
		if d.CatchAll() || !wantsClientCert(d) {
			continue
		}
		if d.Pipeline.TLS.MinVersion == "1.3" {
			ask13 = append(ask13, names(d)...)
		} else {
			ask = append(ask, names(d)...)
		}
	}
	for _, p := range []struct {
		sni []string
		min string
	}{{ask13, "tls1.3"}, {ask, "tls1.2"}} {
		if len(p.sni) > 0 {
			conn = append(conn, obj{"match": obj{"sni": p.sni}, "protocol_min": p.min, "client_authentication": obj{"mode": "request"}})
		}
	}
	if len(strict) > 0 {
		conn = append(conn, obj{"match": obj{"sni": strict}, "protocol_min": "tls1.3"})
	}
	conn = append(conn, obj{"protocol_min": "tls1.2"})

	route := []any{obj{"handle": []any{obj{"handler": "ayana"}}}}
	doc := obj{
		"admin": obj{"disabled": true, "config": obj{"persist": false}},
		// Certificate failures are logged as errors; the rest is noise next to Ayana's own log.
		"logging": obj{"logs": obj{"default": obj{"level": "ERROR"}}},
		"storage": obj{"module": "file_system", "root": in.cfg.DataDir},
		"apps": obj{
			"http": obj{
				"http_port":  httpPort,
				"https_port": httpsPort,
				"servers": obj{
					"https": obj{
						"listen":                  []string{in.cfg.HTTPSAddr},
						"routes":                  route,
						"protocols":               []string{"h1", "h2", "h3"},
						"tls_connection_policies": conn,
						// The router decides which sites redirect to HTTPS.
						"automatic_https": obj{"disable_redirects": true},
					},
					"http": obj{
						"listen":          []string{in.cfg.HTTPAddr},
						"routes":          route,
						"automatic_https": obj{"disable_redirects": true},
					},
				},
			},
			"tls": tlsApp,
			// Ayana's own CA never touches the system trust store; trust it by hand.
			"pki": obj{"certificate_authorities": obj{"local": obj{"name": "Ayana Local CA", "install_trust": false}}},
			"events": obj{"subscriptions": []any{obj{
				"events":   []string{"cert_obtained", "cert_failed"},
				"handlers": []any{obj{"handler": "ayana_certs"}},
			}}},
		},
	}
	if len(ask13)+len(ask) > 0 {
		// Caddy would otherwise refuse a Host that differs from the TLS name for every site once
		// one asks for certificates. The step itself checks the certificate, so nothing gets past.
		doc["apps"].(obj)["http"].(obj)["servers"].(obj)["https"].(obj)["strict_sni_host"] = false
	}
	b, err := json.Marshal(doc)
	if err != nil {
		return nil, "", err
	}
	h := sha256.Sum256(b)
	return b, hex.EncodeToString(h[:]), nil
}

func wantsClientCert(d config.Domain) (yes bool) {
	config.EachNode(d.Routes.Nodes, func(n *config.Node) { yes = yes || n.Kind == config.NodeClientCert })
	return yes
}

func port(addr string) (int, error) {
	_, p, err := net.SplitHostPort(addr)
	if err != nil {
		return 0, err
	}
	var n int
	_, err = fmt.Sscanf(p, "%d", &n)
	return n, err
}

/* ---------------- certificate status ---------------- */

// Status is one site's certificate as the dashboard shows it.
type Status struct {
	SiteID   string     `json:"site_id"`
	Host     string     `json:"host"`
	Mode     string     `json:"mode"`
	Status   string     `json:"status"` // active | pending | error | expired | none | off
	Issuer   string     `json:"issuer,omitempty"`
	NotAfter *time.Time `json:"not_after,omitempty"`
	Names    []string   `json:"names,omitempty"`
	Error    string     `json:"error,omitempty"`
}

// Certificates reports every site's certificate. in may be nil (HTTPS is off).
func (in *Ingress) Certificates(sites []config.Domain) []Status {
	out := make([]Status, 0, len(sites))
	for _, d := range sites {
		if d.CatchAll() {
			continue
		}
		s := Status{SiteID: d.ID, Host: d.Host, Mode: d.CertMode(), Names: names(d)}
		switch {
		case s.Mode == "none":
			s.Status = "none"
		case in == nil:
			s.Status = "off"
			s.Error = "Ayana is running without HTTPS. Start it with -https to serve certificates."
		case s.Mode == "upload":
			s.fill(firstCert([]byte(d.Cert.CertPEM)))
		default:
			s.fill(in.stored(names(d)[0]))
			if s.Status == "" {
				s.Status = "pending"
				if v, ok := attempts.Load(names(d)[0]); ok && v.(string) != "" {
					s.Status, s.Error = "error", v.(string)
				}
			}
		}
		out = append(out, s)
	}
	return out
}

func (s *Status) fill(c *x509.Certificate) {
	if c == nil {
		return
	}
	t := c.NotAfter
	s.NotAfter = &t
	s.Issuer = c.Issuer.CommonName
	if s.Issuer == "" && len(c.Issuer.Organization) > 0 {
		s.Issuer = c.Issuer.Organization[0]
	}
	s.Status = "active"
	if time.Now().After(t) {
		s.Status = "expired"
	}
}

// stored finds the newest certificate Caddy keeps for a name, whichever CA issued it.
func (in *Ingress) stored(name string) *x509.Certificate {
	safe := certmagic.StorageKeys.Safe(name)
	matches, _ := filepath.Glob(filepath.Join(in.cfg.DataDir, "certificates", "*", safe, safe+".crt"))
	var best *x509.Certificate
	for _, m := range matches {
		b, err := os.ReadFile(m)
		if err != nil {
			continue
		}
		if c := firstCert(b); c != nil && (best == nil || c.NotAfter.After(best.NotAfter)) {
			best = c
		}
	}
	return best
}

func firstCert(b []byte) *x509.Certificate {
	blk, _ := pem.Decode(b)
	if blk == nil {
		return nil
	}
	c, err := x509.ParseCertificate(blk.Bytes)
	if err != nil {
		return nil
	}
	return c
}

// LocalCA is the root certificate of Ayana's own CA, for adding to a trust store.
func (in *Ingress) LocalCA() ([]byte, error) {
	b, err := os.ReadFile(filepath.Join(in.cfg.DataDir, "pki", "authorities", "local", "root.crt"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("the local CA is created with the first internal certificate")
	}
	return b, err
}
