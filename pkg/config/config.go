package config

import (
	"net"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata" // schedule matches name time zones; the edge may run where none are installed
)

// HostName is an address without its port: "shop.example.com:8443" → "shop.example.com",
// "[::1]:8080" → "::1".
func HostName(addr string) string {
	if h, _, err := net.SplitHostPort(addr); err == nil {
		return h
	}
	return strings.Trim(addr, "[]")
}

// PublicName reports whether a public CA could issue a certificate for addr: a dotted
// name, not an IP, not localhost.
func PublicName(addr string) bool {
	h := strings.TrimPrefix(HostName(addr), "*.")
	if net.ParseIP(h) != nil || !strings.Contains(h, ".") {
		return false
	}
	return !strings.HasSuffix(h, ".localhost") && !strings.HasSuffix(h, ".local") && !strings.HasSuffix(h, ".internal") && !strings.HasSuffix(h, ".test")
}

// Domain is everything Ayana knows about one host: its checks (pipeline), where its
// traffic goes (routes), and how its error responses are cleaned (sanitizer).
// JSON names match apps/dashboard/src/lib/types.ts.
//
// In the dashboard a Domain is called a Site: its Host is any address visitors reach it by,
// a domain, a wildcard (*.example.com), an IP or host:port.
type Domain struct {
	ID          string          `json:"id"`
	Host        string          `json:"host"`
	Access      string          `json:"access"` // how traffic arrives: tunnel | direct | local
	Aliases     []string        `json:"aliases"`
	Cert        Cert            `json:"cert"`
	Pipeline    Pipeline        `json:"pipeline"`
	Routes      RouteGraph      `json:"routes"`
	Placeholder Placeholder     `json:"placeholder"`
	Sanitizer   []SanitizerRule `json:"response_sanitizer"`
	Version     int             `json:"version"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

// Cert is how a site gets its HTTPS certificate.
//
//	auto     ACME (Let's Encrypt, ZeroSSL) for public names; Ayana's local CA for IPs and LAN names
//	internal Ayana's own local CA for every name, e.g. for testing
//	wildcard ACME over DNS (Cloudflare), for *.example.com
//	upload   a certificate and key the operator brings
//	none     plain HTTP here (a tunnel or load balancer does HTTPS)
type Cert struct {
	Mode        string `json:"mode"`
	CertPEM     string `json:"cert_pem,omitempty"`     // upload: the chain, public
	KeyPEM      string `json:"key_pem,omitempty"`      // upload: secret, never leaves the edge
	DNSProvider string `json:"dns_provider,omitempty"` // wildcard: cloudflare
	DNSToken    string `json:"dns_token,omitempty"`    // wildcard: secret, never leaves the edge
	// Set only in API answers, so the dashboard knows a secret is stored without seeing it.
	HasKey   bool `json:"has_key,omitempty"`
	HasToken bool `json:"has_token,omitempty"`
}

// Placeholder is what visitors get while a domain has no route yet.
type Placeholder struct {
	Kind string `json:"kind"`          // soon | 404 | redirect
	URL  string `json:"url,omitempty"` // for redirect
}

/* ---------------- Pipeline: the fixed checks, in protocol order ---------------- */

type Pipeline struct {
	TLS       TLS       `json:"tls"`
	RateLimit RateLimit `json:"rate_limit"`
	GeoIP     GeoIP     `json:"geo_ip"`
	WAF       WAF       `json:"waf"`
	Auth      Auth      `json:"auth"`
	Cache     Cache     `json:"cache"`
	Sanitizer Masking   `json:"sanitizer"`
}

// Cache keeps GET answers at the edge and merges identical requests that arrive together
// (singleflight), so a burst of visitors costs the service one call.
type Cache struct {
	Enabled   bool     `json:"enabled"`
	TTLS      int      `json:"ttl_s"`       // how long an answer is reused
	MaxBodyKB int      `json:"max_body_kb"` // bigger answers pass through uncached
	Paths     []string `json:"paths"`       // path prefixes; empty = every GET/HEAD
	Coalesce  bool     `json:"coalesce"`    // identical concurrent GETs share one upstream call
}

type TLS struct {
	ForceHTTPS bool   `json:"force_https"`
	HSTS       bool   `json:"hsts"`
	MinVersion string `json:"min_version"` // 1.2 | 1.3
	HTTP3      bool   `json:"http3"`
}

type RateLimit struct {
	Enabled   bool   `json:"enabled"`
	RPS       int    `json:"rps"`
	Burst     int    `json:"burst"`
	Key       string `json:"key"` // ip | api_key | header
	KeyHeader string `json:"key_header,omitempty"`
	Status    int    `json:"status"` // 429 | 503
}

type GeoIP struct {
	Enabled bool     `json:"enabled"`
	Mode    string   `json:"mode"` // block | allow
	Country []string `json:"block_countries"`
	ASN     []string `json:"block_asn"`
	AllowIP []string `json:"allow_ips"`
}

type WAF struct {
	Enabled          bool            `json:"enabled"`
	Mode             string          `json:"mode"` // detection | prevention
	Ruleset          string          `json:"ruleset"`
	Paranoia         int             `json:"paranoia"`
	AnomalyThreshold int             `json:"anomaly_threshold"`
	Exclusions       []WAFExclusion  `json:"exclusions"`
}

type WAFExclusion struct {
	RuleID string `json:"rule_id"`
	Path   string `json:"path"`
}

type Auth struct {
	Enabled   bool        `json:"enabled"`
	Kind      string      `json:"kind,omitempty"` // basic | api_key | jwt
	Realm     string      `json:"realm"`
	Users     []BasicUser `json:"users"`
	APIHeader string      `json:"api_header"`
	APIKeys   []APIKey    `json:"api_keys"`
	JWT       JWT         `json:"jwt"`
	SkipPaths []string    `json:"skip_paths"`
}

type BasicUser struct {
	Name string `json:"name"`
	Hash string `json:"hash,omitempty"` // bcrypt; stripped before leaving the edge
}

type APIKey struct {
	ID       string     `json:"id"`
	Label    string     `json:"label"`
	Prefix   string     `json:"prefix"`
	Hash     string     `json:"hash,omitempty"` // sha256 of the full key; stripped before leaving the edge
	Created  time.Time  `json:"created"`
	LastUsed *time.Time `json:"last_used,omitempty"`
}

type JWT struct {
	JWKSURL  string `json:"jwks_url"`
	Issuer   string `json:"issuer"`
	Audience string `json:"audience"`
	Header   string `json:"header"`
}

type Masking struct {
	Enabled    bool `json:"enabled"`
	MaskPII    bool `json:"mask_pii"`
	MaskCards  bool `json:"mask_cards"`
	MaskTokens bool `json:"mask_tokens"`
}

/* ---------------- Routes: the free-form tree after the router ---------------- */

// NodeKind names a step in the routing tree.
type NodeKind string

const (
	NodeRouter   NodeKind = "router"
	NodeSplitter NodeKind = "splitter"
	NodeMatch    NodeKind = "match"
	NodeUpstream NodeKind = "upstream"
	NodeMirror   NodeKind = "mirror"
	NodeMock     NodeKind = "mock"
	NodeChaos    NodeKind = "chaos"
	NodeRedirect NodeKind = "redirect"
	NodeTunnel   NodeKind = "tunnel"

	// Steps that change the request or the answer, then pass it on (one cable out).
	NodeRewrite     NodeKind = "rewrite"      // path prefix: strip and/or add
	NodeHeaders     NodeKind = "headers"      // set or remove request and answer headers
	NodeBodyRewrite NodeKind = "body_rewrite" // find and replace (text or RE2 regex) in text answers

	// Steps that keep a route up.
	NodeFailover NodeKind = "failover" // the first cable; the next only when it fails
	NodeBalance  NodeKind = "balance"  // spread over every cable: round robin, least busy, sticky
	NodeRetry    NodeKind = "retry"    // try again on 502/503/504, with a time limit per try

	// Steps that guard one route rather than the whole site.
	NodeLimit       NodeKind = "limit"       // requests per second per visitor
	NodeLogin       NodeKind = "login"       // a username and password
	NodeCache       NodeKind = "cache"       // keep GET answers for a while
	NodeMaintenance NodeKind = "maintenance" // a maintenance page, except for listed addresses
	NodeWaitroom    NodeKind = "waitroom"    // at most N visitors at once, the rest wait
)

// What a match step compares. Empty is a header (or cookie), as before.
const (
	MatchHeader   = "header"
	MatchPath     = "path"     // Value: paths, comma separated; "/api" covers /api and /api/…, "/a*" any start
	MatchMethod   = "method"   // Value: GET,HEAD
	MatchQuery    = "query"    // Header: the parameter; Value: what it must be ("" = present at all)
	MatchIP       = "ip"       // Value: addresses and CIDRs, comma separated
	MatchCountry  = "country"  // Value: ISO codes, comma separated
	MatchSchedule = "schedule" // Days, TimeFrom, TimeTo, TZ
)

// How a balance step picks a cable.
const (
	BalanceRoundRobin = "round_robin"
	BalanceLeastConn  = "least_conn"
	BalanceSticky     = "sticky" // the same visitor address keeps the same cable
	BalanceRandom     = "random"
)

// RouteGraph is the canvas: nodes and the cables between them. Exactly one router.
type RouteGraph struct {
	Nodes []Node `json:"nodes"`
	Edges []Edge `json:"edges"`
}

type Node struct {
	ID   string   `json:"id"`
	Kind NodeKind `json:"kind"`
	// upstream: a registered service, or a one-off address
	ServiceID string   `json:"service_id,omitempty"`
	Address   string   `json:"address,omitempty"`
	Drain     int      `json:"drain_timeout_sec,omitempty"`
	Breaker   *Breaker `json:"circuit_breaker,omitempty"`
	// match
	MatchOn  string `json:"match_on,omitempty"` // header (empty) | path | method | query | ip | country | schedule
	Header   string `json:"header,omitempty"`
	Value    string `json:"value,omitempty"`
	Days     []int  `json:"days,omitempty"`      // schedule: 0 Sunday … 6 Saturday; empty = every day
	TimeFrom string `json:"time_from,omitempty"` // schedule: "09:00"; after TimeTo = overnight
	TimeTo   string `json:"time_to,omitempty"`
	TZ       string `json:"tz,omitempty"` // schedule: IANA zone, like Asia/Jakarta; empty = UTC
	// rewrite
	StripPrefix string `json:"strip_prefix,omitempty"`
	AddPrefix   string `json:"add_prefix,omitempty"`
	// headers
	SetRequest     map[string]string `json:"set_request_headers,omitempty"`
	RemoveRequest  []string          `json:"remove_request_headers,omitempty"`
	SetResponse    map[string]string `json:"set_response_headers,omitempty"`
	RemoveResponse []string          `json:"remove_response_headers,omitempty"`
	// body_rewrite: rules run in order on text answers up to BodyMaxKB (0 = 2048); BodyTypes
	// are the media types it touches (empty = HTML, CSS, JS, JSON, XML, SVG, plain text).
	// LocationFrom → LocationTo replaces the start of a redirect's Location and a cookie's Path.
	BodyRules    []BodyRule `json:"body_rules,omitempty"`
	BodyTypes    []string   `json:"body_types,omitempty"`
	BodyMaxKB    int        `json:"body_max_kb,omitempty"`
	LocationFrom string     `json:"location_from,omitempty"`
	LocationTo   string     `json:"location_to,omitempty"`
	// balance
	Balance string `json:"balance,omitempty"`
	// retry
	Retries   int `json:"retries,omitempty"`
	TimeoutMs int `json:"timeout_ms,omitempty"`
	// limit
	LimitRPS   int `json:"limit_rps,omitempty"`
	LimitBurst int `json:"limit_burst,omitempty"`
	// login: the password arrives once and is kept only as a bcrypt hash
	LoginUser     string `json:"login_user,omitempty"`
	LoginPassword string `json:"login_password,omitempty"` // write-only
	LoginHash     string `json:"login_hash,omitempty"`     // never leaves the edge
	HasLogin      bool   `json:"has_login,omitempty"`      // in answers: a password is set
	// cache
	CacheTTLS int `json:"cache_ttl_s,omitempty"`
	// maintenance (MockBody is the message) and waiting room
	AllowIPs  []string `json:"allow_ips,omitempty"`
	MaxActive int      `json:"max_active,omitempty"`
	// mirror
	SampleRatePct int `json:"sample_rate_pct,omitempty"`
	// mock
	MockStatus int    `json:"mock_status,omitempty"`
	MockBody   string `json:"mock_body,omitempty"`
	MockType   string `json:"mock_content_type,omitempty"`
	// chaos
	LatencyMs    int `json:"latency_ms,omitempty"`
	ErrorRatePct int `json:"error_rate_pct,omitempty"`
	ErrorStatus  int `json:"error_status,omitempty"`
	// redirect
	RedirectURL  string `json:"redirect_url,omitempty"`
	RedirectCode int    `json:"redirect_code,omitempty"`
	KeepPath     bool   `json:"keep_path,omitempty"`
	// tunnel
	TunnelID string `json:"tunnel_id,omitempty"`
	// canvas position, kept so the dashboard redraws the same layout
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// BodyRule is one find and replace. With Regex, Find is an RE2 pattern and Replace may use
// $1 or ${name}; without it both are plain text.
type BodyRule struct {
	Find       string `json:"find"`
	Replace    string `json:"replace"`
	Regex      bool   `json:"regex,omitempty"`
	IgnoreCase bool   `json:"ignore_case,omitempty"`
}

// Body rewrite limits.
const (
	BodyMaxKBDefault = 2048
	BodyMaxKBLimit   = 10240
	BodyRulesLimit   = 50
)

// CompileBodyRule turns a rule into a regexp. Go's regexp is RE2: linear time, so no pattern
// can hang the edge. Plain-text rules compile to an escaped pattern, so case-insensitive ones
// work too.
func CompileBodyRule(r BodyRule) (*regexp.Regexp, error) {
	pat := r.Find
	if !r.Regex {
		pat = regexp.QuoteMeta(pat)
	}
	if r.IgnoreCase {
		pat = "(?i)" + pat
	}
	return regexp.Compile(pat)
}

// BodyTypesDefault are the answers a body rewrite touches when its list is empty.
var BodyTypesDefault = []string{"text/html", "text/css", "text/plain", "text/javascript", "application/javascript", "application/json", "application/xml", "text/xml", "image/svg+xml"}

type Breaker struct {
	ErrorThresholdPct int `json:"error_threshold_pct"`
	CooldownSec       int `json:"cooldown_sec"`
}

type Edge struct {
	ID     string `json:"id"`
	From   string `json:"from"`
	To     string `json:"to"`
	Weight *int   `json:"weight,omitempty"` // only on edges leaving a splitter
}

/* ---------------- Response sanitizer ---------------- */

type SanitizerRule struct {
	ID               string      `json:"id"`
	MatchStatus      []int       `json:"match_status"`
	MatchContentType string      `json:"match_content_type"`
	Action           string      `json:"action"` // mutate_json | allowlist | rewrite
	Operations       []Operation `json:"operations,omitempty"`
	AllowKeys        []string    `json:"allow_keys,omitempty"`
	RewriteBody      string      `json:"rewrite_body,omitempty"`
	RewriteType      string      `json:"rewrite_content_type,omitempty"`
}

type Operation struct {
	Op    string `json:"op"` // replace | delete | inject
	Path  string `json:"path"`
	Value string `json:"value,omitempty"`
}

/* ---------------- Services ---------------- */

// Service is a backend registered by hand: any URL, wherever it runs.
type Service struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	URL           string    `json:"url"`
	HealthPath    string    `json:"health_path"`
	IntervalS     int       `json:"interval_s"`
	TimeoutS      int       `json:"timeout_s"`
	SkipTLSVerify bool      `json:"skip_tls_verify"`
	HostHeader    string    `json:"host_header,omitempty"`
	Tags          []string  `json:"tags"`
	Notes         string    `json:"notes,omitempty"`
	UpdatedAt     time.Time `json:"updated_at"`
}

/* ---------------- Snapshots ---------------- */

// Snapshot is one applied version of a domain, kept for history and rollback.
type Snapshot struct {
	ID        int64     `json:"id"`
	DomainID  string    `json:"domain_id"`
	Version   int       `json:"version"`
	Author    string    `json:"author"`
	Summary   string    `json:"summary"`
	Config    Domain    `json:"config"`
	CreatedAt time.Time `json:"created_at"`
}

// EdgeState is the whole configuration of one edge: what a backup holds and what an
// edge-wide snapshot records.
type EdgeState struct {
	Sites    []Domain  `json:"sites"`
	Services []Service `json:"services"`
}

// EdgeSnapshot is one point on the Topology timeline.
type EdgeSnapshot struct {
	ID        int64      `json:"id"`
	Author    string     `json:"author"`
	Summary   string     `json:"summary"`
	Sites     int        `json:"sites"`
	Services  int        `json:"services"`
	CreatedAt time.Time  `json:"created_at"`
	State     *EdgeState `json:"state,omitempty"` // only when one snapshot is asked for
}

// BackupFormat marks files written by "Download backup".
const BackupFormat = "ayana-backup/1"

// Backup is the file a person downloads and can restore later, here or on another edge.
type Backup struct {
	Format    string    `json:"format"`
	CreatedAt time.Time `json:"created_at"`
	State     EdgeState `json:"state"`
}

// Defaults fills empty fields with safe values, so a domain with only a host still works.
func (d *Domain) Defaults() {
	p := &d.Pipeline
	if p.TLS.MinVersion == "" {
		p.TLS = TLS{ForceHTTPS: true, HSTS: true, MinVersion: "1.2", HTTP3: true}
	}
	if p.RateLimit.RPS == 0 {
		p.RateLimit.RPS, p.RateLimit.Burst = 100, 200
	}
	if p.RateLimit.Key == "" {
		p.RateLimit.Key = "ip"
	}
	if p.RateLimit.Status == 0 {
		p.RateLimit.Status = 429
	}
	if p.GeoIP.Mode == "" {
		p.GeoIP.Mode = "block"
	}
	if p.WAF.Mode == "" {
		p.WAF.Mode, p.WAF.Ruleset, p.WAF.Paranoia, p.WAF.AnomalyThreshold = "detection", "owasp-crs-v4", 1, 5
	}
	if p.Cache.TTLS == 0 {
		// Never set: off, but ready with sensible numbers when switched on.
		p.Cache.TTLS, p.Cache.MaxBodyKB, p.Cache.Coalesce = 60, 512, true
	}
	if p.Cache.MaxBodyKB == 0 {
		p.Cache.MaxBodyKB = 512
	}
	orEmpty(&p.Cache.Paths)
	if p.Auth.Realm == "" {
		p.Auth.Realm = "Restricted"
	}
	if p.Auth.APIHeader == "" {
		p.Auth.APIHeader = "X-API-Key"
	}
	if p.Auth.JWT.Header == "" {
		p.Auth.JWT.Header = "Authorization"
	}
	if d.Access == "" {
		d.Access = "direct"
	}
	if d.Cert.Mode == "" {
		// Behind a tunnel or on a LAN the certificate lives elsewhere (or nowhere). "auto"
		// picks the issuer per name: a public CA for public names, Ayana's own CA for IPs
		// and LAN names. A wildcard needs the DNS challenge.
		switch {
		case d.Access != "direct":
			d.Cert.Mode = "none"
		case strings.HasPrefix(d.Host, "*."):
			d.Cert.Mode = "wildcard"
		default:
			d.Cert.Mode = "auto"
		}
	}
	d.Cert.HasKey, d.Cert.HasToken = false, false
	if d.Placeholder.Kind == "" {
		d.Placeholder.Kind = "soon"
	}
	if len(d.Routes.Nodes) == 0 {
		d.Routes.Nodes = []Node{{ID: "router", Kind: NodeRouter}}
	}
	// Lists are never null on the wire.
	orEmpty(&d.Aliases)
	orEmpty(&p.GeoIP.Country)
	orEmpty(&p.GeoIP.ASN)
	orEmpty(&p.GeoIP.AllowIP)
	orEmpty(&p.Auth.SkipPaths)
	if p.WAF.Exclusions == nil {
		p.WAF.Exclusions = []WAFExclusion{}
	}
	if p.Auth.Users == nil {
		p.Auth.Users = []BasicUser{}
	}
	if p.Auth.APIKeys == nil {
		p.Auth.APIKeys = []APIKey{}
	}
	if d.Routes.Edges == nil {
		d.Routes.Edges = []Edge{}
	}
	if d.Sanitizer == nil {
		d.Sanitizer = []SanitizerRule{}
	}
}

func orEmpty(s *[]string) {
	if *s == nil {
		*s = []string{}
	}
}

// Defaults fills a service's empty health-check fields.
func (s *Service) Defaults() {
	if s.HealthPath == "" {
		s.HealthPath = "/healthz"
	}
	if s.IntervalS == 0 {
		s.IntervalS = 10
	}
	if s.TimeoutS == 0 {
		s.TimeoutS = 3
	}
	if s.Tags == nil {
		s.Tags = []string{}
	}
}
