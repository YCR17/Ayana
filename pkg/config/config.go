package config

import (
	"fmt"
	"net"
	"regexp"
	"slices"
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

// AnyHost is the address of the site that takes what no other site does: a request for a
// host that is not on the list. The dashboard calls it "Other sites". There is at most one,
// and it holds no certificate (there is no name to get one for).
const AnyHost = "*"

// CatchAll reports whether this is the site for hosts no other site answers on.
func (d Domain) CatchAll() bool { return d.Host == AnyHost }

// Label is what people read for the site: its address, or "Other sites".
func (d Domain) Label() string {
	if d.CatchAll() {
		return "Other sites"
	}
	return d.Host
}

// Domain is everything Ayana knows about one host: its checks (pipeline), where its
// traffic goes (routes), and how its error responses are cleaned (sanitizer).
// JSON names match apps/dashboard/src/lib/types.ts.
//
// In the dashboard a Domain is called a Site: its Host is any address visitors reach it by,
// a domain, a wildcard (*.example.com), an IP or host:port; or "*" (AnyHost).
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

// TLS is how the site's HTTPS behaves. Whether it has HTTPS at all is its HTTPS step
// (Domain.HTTPS); these settings stay when the step is taken off.
type TLS struct {
	ForceHTTPS bool   `json:"force_https"`
	HSTS       bool   `json:"hsts"`
	MinVersion string `json:"min_version"` // 1.2 | 1.3
	HTTP3      bool   `json:"http3"`
	// AsStep: the site's HTTPS is a step on its routes. False only in a document saved before
	// that, which HTTPSAsStep moves.
	AsStep bool `json:"as_step,omitempty"`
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
	Enabled          bool           `json:"enabled"`
	Mode             string         `json:"mode"` // detection | prevention
	Ruleset          string         `json:"ruleset"`
	Paranoia         int            `json:"paranoia"`
	AnomalyThreshold int            `json:"anomaly_threshold"`
	Exclusions       []WAFExclusion `json:"exclusions"`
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
	Name     string `json:"name"`
	Hash     string `json:"hash,omitempty"`     // bcrypt; stripped before leaving the edge
	Password string `json:"password,omitempty"` // write-only: a new password, hashed on save
}

type APIKey struct {
	ID       string     `json:"id"`
	Label    string     `json:"label"`
	Prefix   string     `json:"prefix"`
	Hash     string     `json:"hash,omitempty"` // sha256 of the full key; stripped before leaving the edge
	Key      string     `json:"key,omitempty"`  // write-only: a new key, hashed on save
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

	// Steps that guard what comes after them: one route, or (in front of the router) the site.
	NodeLimit       NodeKind = "limit"       // requests per second per visitor
	NodeLogin       NodeKind = "login"       // passwords, API keys or a JWT
	NodeCache       NodeKind = "cache"       // keep GET answers for a while
	NodeMaintenance NodeKind = "maintenance" // a maintenance page, except for listed addresses
	NodeWaitroom    NodeKind = "waitroom"    // at most N visitors at once, the rest wait
	NodeFirewall    NodeKind = "firewall"    // OWASP CRS on Coraza
	NodeGeo         NodeKind = "geo"         // countries and networks: block some, or allow only some
	NodeClean       NodeKind = "clean"       // clean error answers (the site's rules) and mask what leaks

	// More steps for what comes in and what goes out.
	NodeBan       NodeKind = "ban"        // decoy paths and repeat offenders: whoever is caught leaves down the "caught" cable
	NodeCORS      NodeKind = "cors"       // answers a browser's preflight and adds the CORS headers
	NodeBodyLimit NodeKind = "body_limit" // a request body bigger than this is refused (413)
	NodeCompress  NodeKind = "compress"   // gzip text answers for visitors that accept it

	NodeAllow NodeKind = "allow" // only the listed addresses go on; everyone else gets 403
	NodeQuery NodeKind = "query" // set and remove query parameters
	// only links signed with the step's key, before they expire
	NodeSigned NodeKind = "signed"
	// at most MaxActive requests at once; more wait up to TimeoutMs
	NodeQueue NodeKind = "queue"
	// answers with the files of a folder in the file manager
	NodeStatic NodeKind = "static"
	// asks your own sign-in server first; only a 2xx goes on
	NodeForwardAuth NodeKind = "forward_auth"
	// only callers with a certificate signed by the step's CA
	NodeClientCert NodeKind = "client_cert"
	// records requests for a few minutes, for debugging; changes nothing
	NodeTap NodeKind = "tap"
	// says when answers go wrong; changes nothing
	NodeAlert NodeKind = "alert"
	// a browser check for visitors that look like scripts
	NodeBotCheck NodeKind = "bot_check"
	// smaller JPEG and PNG answers: scaled down, and WebP for browsers that read it
	NodeImages NodeKind = "images"
	// only calls a webhook sender really signed
	NodeWebhook NodeKind = "webhook"

	// A switch is worked by hand: it has as many cables out as you like, and every request
	// takes the one picked (Node.Active).
	NodeSwitch NodeKind = "switch"

	// A condition holds rules, tried top to bottom; each has its own cable out (Edge.Branch is
	// the rule's id). A request takes the first rule whose match steps all match, runs that
	// rule's steps in order, and leaves down its cable; one that matches none leaves down the
	// "else" cable.
	NodeCondition NodeKind = "condition"

	// A port does nothing to a request and passes it on down its one cable: the way into and
	// out of a group block on the dashboard's map, so cables can go through the block.
	NodePort NodeKind = "port"

	// HTTPS for the whole site: its certificate, the redirect from http:// and HSTS. It stands
	// in front of the routes; a request passes it unchanged. Without it the site is plain HTTP.
	NodeHTTPS NodeKind = "https"
)

// SwitchTime is a window in which a switch takes another of its exits by itself.
type SwitchTime struct {
	Exit string `json:"exit"` // the cable's id
	From string `json:"from"` // "01:00"; a window that ends before it starts runs overnight
	To   string `json:"to"`
	Days []int  `json:"days,omitempty"` // 0 (Sunday) to 6; empty is every day
}

// Rule is one row of a condition: what it checks, what it does, and (by its id) its cable.
type Rule struct {
	ID    string `json:"id"`
	Name  string `json:"name,omitempty"`
	State string `json:"state,omitempty"` // "pass": switched off, skipped
	Match []Node `json:"match,omitempty"` // match steps; all must match (none: every request)
	Steps []Node `json:"steps,omitempty"` // one-way steps run, in order, before it leaves
}

// EachNode calls fn for every node, those inside conditions too, so it can change them.
func EachNode(nodes []Node, fn func(n *Node)) {
	for i := range nodes {
		fn(&nodes[i])
		for j := range nodes[i].Rules {
			EachNode(nodes[i].Rules[j].Match, fn)
			EachNode(nodes[i].Rules[j].Steps, fn)
		}
	}
}

// Step states (Node.State): a step can be switched off without taking it off the map.
const (
	StateOn    = ""
	StatePass  = "pass"  // off: requests go on as if the step weren't there
	StateBlock = "block" // off: requests stop there with 503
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
	MatchOrigin   = "origin"   // Value: where the request came from (Origin*), comma separated; ConnFrom: addresses it connected from
)

// Where a request came from, for a match on origin.
const (
	OriginTunnel   = "tunnel"   // through a trusted tunnel or proxy that told us who the visitor is
	OriginLAN      = "lan"      // straight from a private network, with no proxy in between
	OriginLocal    = "local"    // straight from this machine
	OriginInternet = "internet" // straight from the internet, with no proxy in between
	OriginAddress  = "address"  // the connection comes from one of ConnFrom, whatever it says in headers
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
	// Unplugged: the cable from the site into its first step in front was removed. Requests
	// then go nowhere (502 site_not_connected); the steps and their cables stay as they are.
	// Only means something while there are steps in front (Front).
	Unplugged bool `json:"unplugged,omitempty"`
	// Entry: where the site's cable goes when it was moved off its first step in front, to any
	// other step or end. Empty: that first step (or the router when there is none).
	Entry string `json:"entry,omitempty"`
}

type Node struct {
	ID   string   `json:"id"`
	Kind NodeKind `json:"kind"`
	// State: "" on, "pass" off and passing requests on, "block" off and stopping them.
	State string `json:"state,omitempty"`
	// upstream: a registered service, or a one-off address
	ServiceID string   `json:"service_id,omitempty"`
	Address   string   `json:"address,omitempty"`
	Drain     int      `json:"drain_timeout_sec,omitempty"`
	Breaker   *Breaker `json:"circuit_breaker,omitempty"`
	// match
	MatchOn  string `json:"match_on,omitempty"` // header (empty) | path | method | query | ip | country | schedule | origin
	Header   string `json:"header,omitempty"`
	Value    string `json:"value,omitempty"`
	Days     []int  `json:"days,omitempty"`      // schedule: 0 Sunday … 6 Saturday; empty = every day
	TimeFrom string `json:"time_from,omitempty"` // schedule: "09:00"; after TimeTo = overnight
	TimeTo   string `json:"time_to,omitempty"`
	TZ       string `json:"tz,omitempty"` // schedule: IANA zone, like Asia/Jakarta; empty = UTC
	// origin, with the address kind: addresses and CIDRs the connection itself comes from (a
	// machine or network you know, not the visitor named in a header, which anyone on a private
	// network could write).
	ConnFrom []string `json:"conn_from,omitempty"`
	// origin, with the tunnel kind: when set, a request counts as coming through a tunnel only if
	// the connection also comes from one of these addresses. Without it, the forwarded-address
	// headers alone say so, and anyone on a private network can write those.
	TunnelFrom []string `json:"tunnel_from,omitempty"`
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
	LimitRPS    int    `json:"limit_rps,omitempty"`
	LimitBurst  int    `json:"limit_burst,omitempty"`
	LimitKey    string `json:"limit_key,omitempty"`    // who counts as one: ip (empty) | api_key | header
	LimitHeader string `json:"limit_header,omitempty"` // the header for api_key (X-API-Key) and header
	LimitStatus int    `json:"limit_status,omitempty"` // 429 (empty) | 503
	// login: with Auth, people with passwords, API keys or a JWT (Auth.Enabled is not used).
	// Without it, one person: the password arrives once and is kept only as a bcrypt hash.
	Auth          *Auth  `json:"auth,omitempty"`
	LoginUser     string `json:"login_user,omitempty"`
	LoginPassword string `json:"login_password,omitempty"` // write-only
	LoginHash     string `json:"login_hash,omitempty"`     // never leaves the edge
	HasLogin      bool   `json:"has_login,omitempty"`      // in answers: a password is set
	// cache
	CacheTTLS     int      `json:"cache_ttl_s,omitempty"`
	CacheMaxKB    int      `json:"cache_max_kb,omitempty"`   // bigger answers pass uncached (0 = 512)
	CachePaths    []string `json:"cache_paths,omitempty"`    // path prefixes; empty = every GET/HEAD
	CacheCoalesce bool     `json:"cache_coalesce,omitempty"` // identical GETs at once share one call
	CacheStaleS   int      `json:"cache_stale_s,omitempty"`  // when the service fails, an answer this old past its time still goes out
	// firewall, countries, clean errors (Enabled in these is not used: the step is the switch)
	WAF     *WAF     `json:"waf,omitempty"`
	Geo     *GeoIP   `json:"geo,omitempty"`
	Masking *Masking `json:"masking,omitempty"` // clean: the site's rules (response_sanitizer), masked
	// ban: a visitor who asks for one of BanPaths (empty: BanDefaultPaths) is caught and banned
	// for BanMinutes (0: BanDefaultMinutes). Caught requests leave down the "caught" cable; with
	// none they get a 404 (a 403 once banned), after BanTarpitSec seconds (0 to 10). BanStrikes:
	// that many 401, 403, 404 or firewall answers within a minute also ban (0: off). BanRefuse:
	// a banned visitor gets the 403 even when there is a caught cable. AllowIPs pass unchecked.
	BanPaths     []string `json:"ban_paths,omitempty"`
	BanMinutes   int      `json:"ban_minutes,omitempty"`
	BanTarpitSec int      `json:"ban_tarpit_sec,omitempty"`
	BanStrikes   int      `json:"ban_strikes,omitempty"`
	BanRefuse    bool     `json:"ban_refuse,omitempty"`
	// cors: Origins "*" or a list (empty: none). Methods and Headers empty: the usual methods,
	// and whatever the browser asks for. MaxAge in seconds (0: 600).
	CORSOrigins     []string `json:"cors_origins,omitempty"`
	CORSMethods     []string `json:"cors_methods,omitempty"`
	CORSHeaders     []string `json:"cors_headers,omitempty"`
	CORSCredentials bool     `json:"cors_credentials,omitempty"`
	CORSMaxAge      int      `json:"cors_max_age_s,omitempty"`
	// body_limit: the biggest request body, in KB
	MaxBodyKB int `json:"max_body_kb,omitempty"`
	// splitter: keep a visitor on the branch they first got: "ip" (by address) or "cookie"
	StickyBy string `json:"sticky_by,omitempty"`
	// condition: its rules, each with its own cable (and one more, "else", for the rest)
	Rules []Rule `json:"rules,omitempty"`
	// split, balance switched off and passing: the cable every request takes (its edge id;
	// empty: a split's biggest share, a balancer's first cable)
	PassTo string `json:"pass_to,omitempty"`
	// forward_auth: asks Address; these headers of its answer go on to the service
	CopyHeaders []string `json:"copy_headers,omitempty"`
	// client_cert: the certificate authority (PEM) that must have signed the caller's
	CAPEM string `json:"ca_pem,omitempty"`

	// alert: where to say it (AlertVia "" or "webhook", "discord", "telegram"), at what share
	// of failed answers (percent, 20 when 0); telegram keeps its bot token in Secret
	AlertVia     string `json:"alert_via,omitempty"`
	ChatID       string `json:"chat_id,omitempty"`
	ErrorPercent int    `json:"error_percent,omitempty"`
	// bot_check: ask every visitor, not only those that look like scripts; let search engines by
	ChallengeAll  bool `json:"challenge_all,omitempty"`
	AllowCrawlers bool `json:"allow_crawlers,omitempty"`

	// splitter: the cable to the new version turns it into a canary that ramps by itself,
	// a level every CanaryMinutes (10 when 0), and goes back when more than CanaryErrors
	// percent fail (5 when 0) or answers take over CanaryMs on average (0: not looked at)
	Canary        string `json:"canary,omitempty"`
	CanaryMinutes int    `json:"canary_minutes,omitempty"`
	CanaryErrors  int    `json:"canary_errors,omitempty"`
	CanaryMs      int    `json:"canary_ms,omitempty"`

	// images: the widest a picture is sent (0: as it is), WebP where it is read, and the
	// quality of what is drawn again (80 when 0)
	MaxWidth int  `json:"max_width,omitempty"`
	WebP     bool `json:"webp,omitempty"`
	Quality  int  `json:"quality,omitempty"`

	// static: the folder to serve, and whether addresses with no file of their own get
	// index.html (a single-page app)
	Folder string `json:"folder,omitempty"`
	SPA    bool   `json:"spa,omitempty"`

	// signed and webhook: the shared key. Write-only: the API never sends it back.
	Secret    string `json:"secret,omitempty"`
	HasSecret bool   `json:"has_secret,omitempty"`
	// webhook: how the sender signs ("github", "stripe", "midtrans" or "hmac"), and for "hmac"
	// the header that carries the signature
	Scheme    string `json:"scheme,omitempty"`
	SigHeader string `json:"signature_header,omitempty"`

	// query: parameters to set, and to remove (a name ending in * is a prefix, like utm_*)
	SetQuery    map[string]string `json:"set_query,omitempty"`
	RemoveQuery []string          `json:"remove_query,omitempty"`
	// switch: times of day when another exit is taken instead (first match wins), in TZ
	Schedule []SwitchTime `json:"schedule,omitempty"`
	// switch: the cable every request takes (its edge id). Empty: none picked, requests go nowhere.
	Active string `json:"active,omitempty"`
	// maintenance: addresses that still get through; limit, login, firewall: addresses they let
	// pass unchecked. Waiting room: MaxActive.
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
	Name   string `json:"name,omitempty"`   // only on edges leaving a switch: what that exit is called
	// Branch tells the two cables of a match or a shadow copy in the middle of a route apart:
	// "else" is a match's way for requests that don't match, "copy" is where a shadow copy's
	// copy goes. Empty is the other cable: a match's "matches" way, a copy's "go on" way.
	// Straight off the router a match has its one cable and a copy its copy, as always.
	Branch string `json:"branch,omitempty"`
}

// Cable branches (Edge.Branch). A ban step's plain cable is the way on for everyone else;
// "caught" is where the ones it caught go.
const (
	BranchElse   = "else"
	BranchCopy   = "copy"
	BranchCaught = "caught"
)

// What a ban step uses when it was not told: decoy paths no real visitor asks for (a site that
// really runs WordPress or phpMyAdmin must list its own), and how long a ban lasts.
var BanDefaultPaths = []string{"/.env*", "/.git/*", "/.svn/*", "/.aws/*", "/.ssh/*", "/.DS_Store", "/phpmyadmin*", "/pma/*", "/cgi-bin/*", "/actuator/*", "/server-status"}

const (
	BanDefaultMinutes = 30
	BanMaxMinutes     = 10080 // a week
	BanMaxTarpitSec   = 10
)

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
	HealthTCP     bool      `json:"health_tcp,omitempty"` // dial the port only, no HTTP: for WebSocket-only listeners and raw sockets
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
		case d.Access != "direct" || d.CatchAll():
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
	// The site's cable went to a step that is gone: the cable went with it.
	if e := d.Routes.Entry; e != "" {
		found := false
		for _, n := range d.Routes.Nodes {
			found = found || n.ID == e && n.Kind != NodeRouter
		}
		if !found {
			d.Routes.Entry, d.Routes.Unplugged = "", true
		}
	}
	d.AsSteps()
	// An HTTPS step on a site visitors reach directly asks for a certificate.
	if d.Cert.Mode == "none" && d.Access != "tunnel" && !d.CatchAll() && !strings.HasPrefix(d.Host, "*.") && d.HTTPS() {
		d.Cert.Mode = "auto"
	}
}

// AsSteps moves everything an older document kept on the site itself into steps.
func (d *Domain) AsSteps() {
	d.GuardsAsSteps()
	d.HTTPSAsStep()
}

// HTTPS reports whether the site has HTTPS: an HTTPS step, switched on, that the site's cable
// leads to. One lying on the map with no cable into it does nothing. A document from before
// HTTPS was a step (not moved yet) has it, as it did then.
func (d Domain) HTTPS() bool {
	if !d.Pipeline.TLS.AsStep {
		return true
	}
	// Where the site's cable goes: its first step in front, or wherever that cable was moved.
	head := d.Routes.Entry
	if front := d.Routes.Front(); head == "" && len(front) > 0 {
		head = front[0]
	}
	if head == "" || d.Routes.Unplugged {
		return false
	}
	seen := map[string]bool{head: true}
	for todo := []string{head}; len(todo) > 0; {
		at := todo[0]
		todo = todo[1:]
		for _, n := range d.Routes.Nodes {
			if n.ID == at && n.Kind == NodeHTTPS && n.State == StateOn {
				return true
			}
		}
		for _, e := range d.Routes.Edges {
			if e.From == at && !seen[e.To] {
				seen[e.To] = true
				todo = append(todo, e.To)
			}
		}
	}
	return false
}

// CertMode is how this edge gets the site's certificate now: "none" without HTTPS.
func (d Domain) CertMode() string {
	if d.Cert.Mode == "" || !d.HTTPS() {
		return "none"
	}
	return d.Cert.Mode
}

// The id of the HTTPS step Ayana puts on by itself; one added on the map has a longer one.
const autoHTTPSID = "https"

// HTTPSAsStep puts an HTTPS step first on the site's cable when the site has a certificate
// here. Any other site gets none. Running it again changes nothing, so a step taken off later
// stays off.
func (d *Domain) HTTPSAsStep() {
	t := &d.Pipeline.TLS
	if t.AsStep {
		return
	}
	t.AsStep = true
	if d.Cert.Mode == "" || d.Cert.Mode == "none" {
		return
	}
	for _, n := range d.Routes.Nodes {
		if n.Kind == NodeHTTPS {
			return
		}
	}
	step := Node{ID: autoHTTPSID, Kind: NodeHTTPS}
	at := d.Routes.Entry
	if at == "" {
		d.putInFront([]Node{step})
		return
	}
	// The site's cable was moved to another step: HTTPS goes on that cable, before it.
	inFront := slices.Contains(d.Routes.Front(), at)
	edges := slices.Clone(d.Routes.Edges)
	for i := range edges {
		if inFront && edges[i].To == at {
			edges[i].To = step.ID
		}
	}
	d.Routes.Edges = append(edges, Edge{ID: "https-e-" + step.ID, From: step.ID, To: at})
	d.Routes.Nodes = append(d.Routes.Nodes, step)
	d.Routes.Entry = step.ID
	if front := d.Routes.Front(); len(front) > 0 && front[0] == step.ID {
		d.Routes.Entry = ""
	}
}

// DropAutoHTTPS takes off the HTTPS step Ayana put by itself on a site with no certificate
// (earlier, any site behind a tunnel got one). It reports whether there was one.
func (d *Domain) DropAutoHTTPS() bool {
	if d.Cert.Mode != "" && d.Cert.Mode != "none" {
		return false
	}
	if !slices.ContainsFunc(d.Routes.Nodes, func(n Node) bool { return n.ID == autoHTTPSID && n.Kind == NodeHTTPS }) {
		return false
	}
	next, router := "", ""
	for _, e := range d.Routes.Edges {
		if e.From == autoHTTPSID {
			next = e.To
		}
	}
	for _, n := range d.Routes.Nodes {
		if n.Kind == NodeRouter {
			router = n.ID
		}
	}
	nodes := []Node{}
	for _, n := range d.Routes.Nodes {
		if n.ID != autoHTTPSID {
			nodes = append(nodes, n)
		}
	}
	edges := []Edge{}
	for _, e := range d.Routes.Edges {
		if e.To == autoHTTPSID {
			e.To = next
		}
		if e.From != autoHTTPSID && e.To != "" {
			edges = append(edges, e)
		}
	}
	d.Routes.Nodes, d.Routes.Edges = nodes, edges
	if d.Routes.Entry == autoHTTPSID {
		d.Routes.Entry = next
		if next == router {
			d.Routes.Entry = ""
		}
	}
	return true
}

// GuardsAsSteps moves the checks that used to run in front of every route (clean errors, rate
// limit, countries, firewall, login, cache) into steps in front of the router, in the order a
// request met them, with the same settings, so the site behaves as before. HTTPS stays with
// the site: it happens before a request is read. A check is moved when its switch is on, and
// the switch goes off: the steps are what counts. Running it again changes nothing.
func (d *Domain) GuardsAsSteps() {
	p := &d.Pipeline
	allow := append([]string(nil), p.GeoIP.AllowIP...)
	var chain []Node
	add := func(n Node) { chain = append(chain, n) }
	// The cleaner wrapped every answer, the checks' own too: it goes first.
	if p.Sanitizer.Enabled {
		m := p.Sanitizer
		add(Node{ID: "guard-clean", Kind: NodeClean, Masking: &m})
	}
	if rl := p.RateLimit; rl.Enabled {
		n := Node{ID: "guard-limit", Kind: NodeLimit, LimitRPS: rl.RPS, LimitBurst: rl.Burst, LimitStatus: rl.Status, AllowIPs: allow}
		switch rl.Key {
		case "api_key":
			n.LimitKey, n.LimitHeader = "api_key", p.Auth.APIHeader
		case "header":
			n.LimitKey, n.LimitHeader = "header", rl.KeyHeader
		}
		add(n)
	}
	if p.GeoIP.Enabled {
		g := p.GeoIP
		add(Node{ID: "guard-geo", Kind: NodeGeo, Geo: &g})
	}
	if p.WAF.Enabled {
		w := p.WAF
		add(Node{ID: "guard-firewall", Kind: NodeFirewall, WAF: &w, AllowIPs: allow})
	}
	if p.Auth.Enabled {
		a := p.Auth
		add(Node{ID: "guard-login", Kind: NodeLogin, Auth: &a, AllowIPs: allow})
	}
	if c := p.Cache; c.Enabled {
		n := Node{ID: "guard-cache", Kind: NodeCache, CacheTTLS: c.TTLS, CacheMaxKB: c.MaxBodyKB, CachePaths: c.Paths, CacheCoalesce: c.Coalesce}
		if p.Auth.Enabled {
			n.State = StatePass // a site behind its login was never cached: kept, but off
		}
		add(n)
	}
	p.Sanitizer.Enabled, p.RateLimit.Enabled, p.GeoIP.Enabled, p.WAF.Enabled, p.Auth.Enabled, p.Cache.Enabled = false, false, false, false, false, false
	if len(chain) == 0 {
		return
	}
	d.putInFront(chain)
}

// putInFront cables chain, in order, as the first steps every request passes.
func (d *Domain) putInFront(chain []Node) {
	// "Unplugged" means nothing without steps in front: don't let the new ones bring it to life.
	if len(d.Routes.Front()) == 0 && d.Routes.Entry == "" {
		d.Routes.Unplugged = false
	}
	router := ""
	taken := map[string]bool{}
	for _, n := range d.Routes.Nodes {
		taken[n.ID] = true
		if n.Kind == NodeRouter {
			router = n.ID
		}
	}
	if router == "" {
		router = "router"
		d.Routes.Nodes = append([]Node{{ID: router, Kind: NodeRouter}}, d.Routes.Nodes...)
	}
	fresh := func(id string) string {
		for i := 2; taken[id]; i++ {
			id = fmt.Sprintf("%s-%d", strings.TrimRight(id, "-0123456789"), i)
		}
		taken[id] = true
		return id
	}
	for i := range chain {
		chain[i].ID = fresh(chain[i].ID)
	}
	edgeTaken := map[string]bool{}
	for _, e := range d.Routes.Edges {
		edgeTaken[e.ID] = true
	}
	edge := func(from, to string) Edge {
		id := "guard-e-" + from
		for i := 2; edgeTaken[id]; i++ {
			id = fmt.Sprintf("guard-e-%s-%d", from, i)
		}
		edgeTaken[id] = true
		return Edge{ID: id, From: from, To: to}
	}
	// A request that reached the router before now passes these first.
	if head := d.Routes.Front(); len(head) > 0 {
		d.Routes.Edges = append(d.Routes.Edges, edge(chain[len(chain)-1].ID, head[0]))
	} else {
		d.Routes.Edges = append(d.Routes.Edges, edge(chain[len(chain)-1].ID, router))
	}
	for i := 0; i+1 < len(chain); i++ {
		d.Routes.Edges = append(d.Routes.Edges, edge(chain[i].ID, chain[i+1].ID))
	}
	d.Routes.Nodes = append(d.Routes.Nodes, chain...)
}

// Front is the chain of steps in front of the router, from where requests come in to the one
// that hands them to the router: every request passes them, whatever route it takes after.
// Empty when requests start at the router. A chain that is not a plain line (a step with two
// ways in, a loop) stops where it stops being one; validation says what is wrong.
func (g RouteGraph) Front() []string {
	router := ""
	for _, n := range g.Nodes {
		if n.Kind == NodeRouter {
			router = n.ID
		}
	}
	var chain []string
	seen := map[string]bool{router: true}
	for at := router; ; {
		var in []Edge
		for _, e := range g.Edges {
			if e.To == at {
				in = append(in, e)
			}
		}
		if len(in) != 1 || seen[in[0].From] {
			break
		}
		at = in[0].From
		seen[at] = true
		chain = append([]string{at}, chain...)
	}
	return chain
}

func orEmpty(s *[]string) {
	if *s == nil {
		*s = []string{}
	}
}

// HTTPAddress turns a WebSocket address into the HTTP one that carries it: ws:// is http://
// and wss:// is https://, since a WebSocket is an HTTP request that upgrades. Anything else
// comes back as written.
func HTTPAddress(raw string) string {
	t := strings.TrimSpace(raw)
	switch {
	case len(t) >= 6 && strings.EqualFold(t[:6], "wss://"):
		return "https://" + t[6:]
	case len(t) >= 5 && strings.EqualFold(t[:5], "ws://"):
		return "http://" + t[5:]
	}
	return raw
}

// Defaults fills a service's empty health-check fields.
func (s *Service) Defaults() {
	s.URL = HTTPAddress(s.URL)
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
