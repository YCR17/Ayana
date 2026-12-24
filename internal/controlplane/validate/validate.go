package validate

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"ayana/internal/dataplane/waf"
	"ayana/internal/files"
	"ayana/pkg/config"
)

// Problem is one reason a config can't be applied, pointed at the field that causes it.
type Problem struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

func (p Problem) Error() string { return p.Path + ": " + p.Message }

// A site address: a domain, *.wildcard, an IPv4/IPv6 address or any of those with :port.
var (
	nameRe = regexp.MustCompile(`^(?i)(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$`)
	portRe = regexp.MustCompile(`^\d{1,5}$`)
	// The ids ayana link accepts (internal/tunnel).
	tunnelID = regexp.MustCompile(`^[a-z0-9._-]{3,64}$`)
)

// SiteAddress reports whether h is an address a site can answer on.
func SiteAddress(h string) bool {
	if h == "" || len(h) > 253 {
		return false
	}
	if strings.HasPrefix(h, "[") { // [::1]:8080
		end := strings.Index(h, "]")
		if end < 0 || net.ParseIP(h[1:end]) == nil {
			return false
		}
		rest := h[end+1:]
		return rest == "" || strings.HasPrefix(rest, ":") && portRe.MatchString(rest[1:])
	}
	if net.ParseIP(h) != nil {
		return true
	}
	host, port := h, ""
	if i := strings.LastIndexByte(h, ':'); i > 0 {
		host, port = h[:i], h[i+1:]
		if !portRe.MatchString(port) {
			return false
		}
	}
	return net.ParseIP(host) != nil || nameRe.MatchString(host)
}

// Cert checks a site's certificate settings: the mode fits its addresses, and anything it
// needs (a DNS token, a matching certificate and key) is there.
func Cert(d config.Domain) []Problem {
	var out []Problem
	add := func(path, msg string) { out = append(out, Problem{path, msg}) }
	c := d.Cert
	switch c.Mode {
	case "", "none", "auto", "internal":
		if c.Mode == "auto" && strings.HasPrefix(d.Host, "*.") {
			add("cert.mode", "a wildcard address needs the Wildcard certificate (DNS challenge)")
		}
	case "wildcard":
		if c.DNSProvider != "cloudflare" {
			add("cert.dns_provider", "Cloudflare is the DNS host Ayana can use for now")
		}
		if strings.TrimSpace(c.DNSToken) == "" {
			add("cert.dns_token", "paste a Cloudflare API token that can edit DNS for this zone")
		}
		if !config.PublicName(d.Host) {
			add("cert.mode", "a DNS certificate needs a public name, like *.example.com")
		}
	case "upload":
		pair, err := tls.X509KeyPair([]byte(c.CertPEM), []byte(c.KeyPEM))
		if err != nil {
			add("cert.cert_pem", "the certificate and private key don't form a pair: "+err.Error())
			break
		}
		leaf, err := x509.ParseCertificate(pair.Certificate[0])
		if err != nil {
			add("cert.cert_pem", "the certificate can't be read: "+err.Error())
			break
		}
		name := config.HostName(d.Host)
		if strings.HasPrefix(name, "*.") {
			name = "check" + name[1:]
		}
		if err := leaf.VerifyHostname(name); err != nil {
			add("cert.cert_pem", "the certificate is not for "+d.Host)
		}
		if time.Now().After(leaf.NotAfter) {
			add("cert.cert_pem", "the certificate expired on "+leaf.NotAfter.Format("2 Jan 2006"))
		}
	default:
		add("cert.mode", "choose auto, internal, wildcard, upload or none")
	}
	return out
}

// Domain checks a domain before it is stored and swapped into the router.
// serviceIDs is the set of registered services an upstream may point at.
func Domain(d config.Domain, serviceIDs map[string]bool) []Problem {
	var out []Problem
	add := func(path, format string, a ...any) { out = append(out, Problem{path, fmt.Sprintf(format, a...)}) }

	if d.CatchAll() {
		// No name of its own, so nothing a certificate could be for.
		if len(d.Aliases) > 0 {
			add("aliases", "Other sites already takes every address that is not on the list")
		}
		if d.Cert.Mode != "" && d.Cert.Mode != "none" {
			add("cert.mode", "Other sites has no certificate here: a tunnel or proxy in front does its HTTPS")
		}
		for i, n := range d.Routes.Nodes {
			if n.Kind == config.NodeHTTPS {
				add(fmt.Sprintf("routes.nodes[%d]", i), "Other sites can't have an HTTPS step: there is no name to get a certificate for")
			}
		}
	} else if !SiteAddress(d.Host) {
		add("host", "write a domain, *.wildcard, an IP or host:port, like shop.example.com or 10.0.0.5:8080")
	}
	for i, a := range d.Aliases {
		if !SiteAddress(a) {
			add(fmt.Sprintf("aliases[%d]", i), "write a domain, an IP or host:port")
		}
	}
	switch d.Access {
	case "tunnel", "direct", "local":
	default:
		add("access", "choose tunnel, direct or local")
	}
	out = append(out, Cert(d)...)

	p := d.Pipeline
	if p.RateLimit.Enabled {
		if p.RateLimit.RPS < 1 {
			add("pipeline.rate_limit.rps", "must be at least 1")
		}
		if p.RateLimit.Burst < p.RateLimit.RPS {
			add("pipeline.rate_limit.burst", "must be at least the rate")
		}
		if p.RateLimit.Key == "header" && p.RateLimit.KeyHeader == "" {
			add("pipeline.rate_limit.key_header", "name the header to count by")
		}
	}
	if p.WAF.Paranoia < 0 || p.WAF.Paranoia > 4 {
		add("pipeline.waf.paranoia", "use 1 to 4")
	}
	if p.WAF.Mode != "" && p.WAF.Mode != "detection" && p.WAF.Mode != "prevention" {
		add("pipeline.waf.mode", "choose detection (watch) or prevention (block)")
	}
	if p.WAF.AnomalyThreshold < 0 || p.WAF.AnomalyThreshold > 100 {
		add("pipeline.waf.anomaly_threshold", "use 1 to 100")
	}
	if _, err := waf.Directives(p.WAF); err != nil {
		add("pipeline.waf.exclusions", "%s", err.Error())
	}
	if c := p.Cache; c.Enabled {
		if c.TTLS < 1 || c.TTLS > 86400 {
			add("pipeline.cache.ttl_s", "keep answers between 1 second and 1 day")
		}
		if c.MaxBodyKB < 1 || c.MaxBodyKB > 10240 {
			add("pipeline.cache.max_body_kb", "use 1 to 10240 KB")
		}
		for i, pth := range c.Paths {
			if !strings.HasPrefix(pth, "/") {
				add(fmt.Sprintf("pipeline.cache.paths[%d]", i), "a path starts with /, like /api/products")
			}
		}
	}
	if p.Auth.Enabled {
		switch p.Auth.Kind {
		case "basic":
			if len(p.Auth.Users) == 0 {
				add("pipeline.auth.users", "add at least one person, or nobody can sign in")
			}
		case "api_key":
			if p.Auth.APIHeader == "" {
				add("pipeline.auth.api_header", "name the header that carries the key")
			}
		case "jwt":
			if _, err := url.ParseRequestURI(p.Auth.JWT.JWKSURL); err != nil {
				add("pipeline.auth.jwt.jwks_url", "write the full JWKS URL")
			}
		default:
			add("pipeline.auth.kind", "choose basic, api_key or jwt")
		}
	}

	out = append(out, routes(d.Routes, serviceIDs)...)

	for i, r := range d.Sanitizer {
		path := fmt.Sprintf("response_sanitizer[%d]", i)
		if len(r.MatchStatus) == 0 {
			add(path+".match_status", "list at least one status")
		}
		switch r.Action {
		case "mutate_json":
			for j, op := range r.Operations {
				if op.Path == "" {
					add(fmt.Sprintf("%s.operations[%d].path", path, j), "name the field")
				}
				if op.Op != "replace" && op.Op != "delete" && op.Op != "inject" {
					add(fmt.Sprintf("%s.operations[%d].op", path, j), "use replace, delete or inject")
				}
			}
		case "allowlist":
			if len(r.AllowKeys) == 0 {
				add(path+".allow_keys", "keep at least one field")
			}
		case "rewrite":
		default:
			add(path+".action", "use mutate_json, allowlist or rewrite")
		}
	}

	if d.Placeholder.Kind == "redirect" {
		if u, err := url.Parse(d.Placeholder.URL); err != nil || !u.IsAbs() {
			add("placeholder.url", "write a full URL to redirect to")
		}
	}
	return out
}

func end(k config.NodeKind) bool {
	return k == config.NodeUpstream || k == config.NodeTunnel || k == config.NodeMock || k == config.NodeRedirect || k == config.NodeStatic
}

// oneWay: steps with one cable out, which may also stand in front of the router.
func oneWay(k config.NodeKind) bool {
	switch k {
	case config.NodeChaos, config.NodeRewrite, config.NodeHeaders, config.NodeBodyRewrite, config.NodeRetry,
		config.NodeLimit, config.NodeLogin, config.NodeCache, config.NodeMaintenance, config.NodeWaitroom,
		config.NodeFirewall, config.NodeGeo, config.NodeClean, config.NodePort,
		config.NodeCORS, config.NodeBodyLimit, config.NodeCompress, config.NodeHTTPS,
		config.NodeAllow, config.NodeQuery, config.NodeSigned, config.NodeWebhook, config.NodeQueue,
		config.NodeForwardAuth, config.NodeClientCert, config.NodeTap, config.NodeAlert, config.NodeBotCheck, config.NodeImages:
		return true
	}
	return false
}

type placed struct {
	n    config.Node
	path string
	role string // "" on the routes; inside a condition's rule: "match" (what it checks) or "step"
}

// flatten lists the nodes and, after each condition, the steps inside its rules, with their paths.
func flatten(nodes []config.Node, path string, role string) []placed {
	var out []placed
	for i, n := range nodes {
		p := fmt.Sprintf("%s[%d]", path, i)
		out = append(out, placed{n, p, role})
		for j, r := range n.Rules {
			rp := fmt.Sprintf("%s.rules[%d]", p, j)
			out = append(out, flatten(r.Match, rp+".match", "match")...)
			out = append(out, flatten(r.Steps, rp+".steps", "step")...)
		}
	}
	return out
}

// login checks a login step's people, keys or token settings. Paths are suffixes.
func login(a config.Auth) []Problem {
	var out []Problem
	add := func(p, m string) { out = append(out, Problem{p, m}) }
	switch a.Kind {
	case "", "basic":
		if len(a.Users) == 0 {
			add(".users", "add at least one person, or nobody can sign in")
		}
		seen := map[string]bool{}
		for i, u := range a.Users {
			p := fmt.Sprintf(".users[%d]", i)
			if strings.TrimSpace(u.Name) == "" || strings.Contains(u.Name, ":") {
				add(p+".name", "write a username, without a colon")
			}
			if seen[u.Name] {
				add(p+".name", u.Name+" is listed twice")
			}
			seen[u.Name] = true
			if u.Hash == "" && u.Password == "" {
				add(p+".password", "set a password")
			} else if u.Password != "" && len(u.Password) < 8 {
				add(p+".password", "use at least 8 characters")
			}
		}
	case "api_key":
		if !headerName.MatchString(a.APIHeader) {
			add(".api_header", "name the header that carries the key")
		}
		if len(a.APIKeys) == 0 {
			add(".api_keys", "make at least one key, or nobody gets in")
		}
		for i, k := range a.APIKeys {
			if k.Hash == "" && len(k.Key) < 16 {
				add(fmt.Sprintf(".api_keys[%d]", i), "a key needs at least 16 characters")
			}
		}
	case "jwt":
		if u, err := url.ParseRequestURI(a.JWT.JWKSURL); err != nil || u.Host == "" {
			add(".jwt.jwks_url", "write the full JWKS URL")
		}
	default:
		add(".kind", "choose basic, api_key or jwt")
	}
	for _, p := range a.SkipPaths {
		if !strings.HasPrefix(p, "/") {
			add(".skip_paths", fmt.Sprintf("%q: a path starts with /", p))
		}
	}
	return out
}

func routes(g config.RouteGraph, serviceIDs map[string]bool) []Problem {
	var out []Problem
	add := func(path, format string, a ...any) { out = append(out, Problem{path, fmt.Sprintf(format, a...)}) }
	addIPs := func(path string, ips []string) {
		for _, ip := range ips {
			if !ipOrCIDR(ip) {
				add(path, "%q is not an address or a range like 10.0.0.0/8", ip)
			}
		}
	}

	nodes := map[string]config.Node{}
	inner := map[string]bool{} // steps inside a condition: no cables of their own
	routers := 0
	for _, it := range flatten(g.Nodes, "routes.nodes", "") {
		n, path := it.n, it.path
		switch it.role {
		case "match":
			inner[n.ID] = true
			if n.Kind != config.NodeMatch {
				add(path+".kind", "what a rule checks is match steps (a path, a header, a country…), not a %s", n.Kind)
			}
			if n.State == config.StateBlock {
				add(path+".state", "a check in a rule is on or off (pass), not block")
			}
		case "step":
			inner[n.ID] = true
			if n.Kind == config.NodeHTTPS {
				add(path+".kind", "HTTPS is for the whole site: put its step in front of the routes, not in a rule")
			}
			if !oneWay(n.Kind) {
				add(path+".kind", "a rule's steps have one way on (a header step, a limit, a login…), not a %s", n.Kind)
			}
		}
		if n.ID == "" {
			add(path+".id", "missing")
			continue
		}
		if _, dup := nodes[n.ID]; dup {
			add(path+".id", "%q is used twice", n.ID)
		}
		nodes[n.ID] = n
		switch n.State {
		case config.StateOn:
		case config.StatePass, config.StateBlock:
			if n.Kind == config.NodeRouter {
				add(path+".state", "the router can't be switched off")
			} else if n.State == config.StatePass && end(n.Kind) {
				add(path+".state", "an end has nothing to pass requests on to: switch it off with block")
			}
		default:
			add(path+".state", "use pass or block, or leave it empty (on)")
		}
		switch n.Kind {
		case config.NodeRouter:
			routers++
		case config.NodeUpstream:
			if (n.ServiceID == "") == (n.Address == "") {
				add(path, "point an upstream at a service or an address, not both or neither")
			} else if n.ServiceID != "" && !serviceIDs[n.ServiceID] {
				add(path+".service_id", "service %q does not exist", n.ServiceID)
			} else if n.Address != "" {
				if u, err := url.Parse(n.Address); err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
					add(path+".address", "write a full http:// or https:// address")
				}
			}
			if n.Breaker != nil && (n.Breaker.ErrorThresholdPct < 1 || n.Breaker.ErrorThresholdPct > 100) {
				add(path+".circuit_breaker.error_threshold_pct", "use 1 to 100")
			}
		case config.NodeMatch:
			for _, p := range match(n) {
				add(path+p.Path, "%s", p.Message)
			}
		case config.NodeCondition:
			ids := map[string]bool{}
			for j, r := range n.Rules {
				p := fmt.Sprintf("%s.rules[%d]", path, j)
				switch {
				case r.ID == "" || r.ID == config.BranchElse || r.ID == config.BranchCopy:
					add(p+".id", "a rule needs an id of its own (not else or copy)")
				case ids[r.ID]:
					add(p+".id", "%q is used twice", r.ID)
				}
				ids[r.ID] = true
				if r.State != config.StateOn && r.State != config.StatePass {
					add(p+".state", "a rule is on, or off (pass)")
				}
			}
		case config.NodeRewrite:
			if n.StripPrefix == "" && n.AddPrefix == "" {
				add(path, "a path rewrite needs a prefix to remove or to add")
			}
			for f, v := range map[string]string{"strip_prefix": n.StripPrefix, "add_prefix": n.AddPrefix} {
				if v != "" && !strings.HasPrefix(v, "/") {
					add(path+"."+f, "start it with /, like /api")
				}
			}
		case config.NodeHeaders:
			if len(n.SetRequest)+len(n.RemoveRequest)+len(n.SetResponse)+len(n.RemoveResponse) == 0 {
				add(path, "a headers step needs at least one header to set or remove")
			}
			for _, h := range append(append(keys(n.SetRequest), n.RemoveRequest...), append(keys(n.SetResponse), n.RemoveResponse...)...) {
				if !headerName.MatchString(h) {
					add(path, "%q is not a header name", h)
				} else if reservedHeader(h) {
					add(path, "%s is set by Ayana itself and can't be changed here", h)
				}
			}
		case config.NodeBodyRewrite:
			for _, p := range bodyRewrite(n) {
				add(path+p.Path, "%s", p.Message)
			}
		case config.NodeBalance:
			switch n.Balance {
			case "", config.BalanceRoundRobin, config.BalanceLeastConn, config.BalanceSticky, config.BalanceRandom:
			default:
				add(path+".balance", "use round_robin, least_conn, sticky or random")
			}
		case config.NodeRetry:
			if n.Retries < 0 || n.Retries > 5 {
				add(path+".retries", "use 0 to 5")
			}
			if n.TimeoutMs < 0 || n.TimeoutMs > 300000 {
				add(path+".timeout_ms", "use 0 (no limit) to 300000 ms")
			}
		case config.NodeLimit:
			if n.LimitRPS < 1 || n.LimitRPS > 100000 {
				add(path+".limit_rps", "use 1 to 100000 requests per second")
			}
			if n.LimitBurst < 0 {
				add(path+".limit_burst", "can't be negative")
			}
			switch n.LimitKey {
			case "", "ip", "api_key":
			case "header":
				if !headerName.MatchString(n.LimitHeader) {
					add(path+".limit_header", "name the header to count by")
				}
			default:
				add(path+".limit_key", "count by ip, api_key or header")
			}
			if n.LimitHeader != "" && !headerName.MatchString(n.LimitHeader) {
				add(path+".limit_header", "%q is not a header name", n.LimitHeader)
			}
			if n.LimitStatus != 0 && n.LimitStatus != 429 && n.LimitStatus != 503 {
				add(path+".limit_status", "answer 429 or 503")
			}
			addIPs(path+".allow_ips", n.AllowIPs)
		case config.NodeLogin:
			addIPs(path+".allow_ips", n.AllowIPs)
			if n.Auth != nil {
				for _, p := range login(*n.Auth) {
					add(path+".auth"+p.Path, "%s", p.Message)
				}
				break
			}
			if strings.TrimSpace(n.LoginUser) == "" || strings.ContainsAny(n.LoginUser, ":") {
				add(path+".login_user", "write a username, without a colon")
			}
			if n.LoginHash == "" && n.LoginPassword == "" {
				add(path+".login_password", "set a password")
			} else if n.LoginPassword != "" && len(n.LoginPassword) < 8 {
				add(path+".login_password", "use at least 8 characters")
			}
		case config.NodeCache:
			if n.CacheStaleS < 0 || n.CacheStaleS > 86400*7 {
				add(path+".cache_stale_s", "use up to 7 days (0 = off)")
			}
			if n.CacheTTLS < 1 || n.CacheTTLS > 86400*7 {
				add(path+".cache_ttl_s", "use 1 second to 7 days")
			}
			if n.CacheMaxKB < 0 || n.CacheMaxKB > 10240 {
				add(path+".cache_max_kb", "use 1 to 10240 KB (0 = 512)")
			}
			for _, p := range n.CachePaths {
				if !strings.HasPrefix(p, "/") {
					add(path+".cache_paths", "%q: a path starts with /, like /api/products", p)
				}
			}
		case config.NodeFirewall:
			addIPs(path+".allow_ips", n.AllowIPs)
			if n.WAF == nil {
				add(path+".waf", "a firewall step needs its settings")
				break
			}
			w := *n.WAF
			if w.Paranoia < 1 || w.Paranoia > 4 {
				add(path+".waf.paranoia", "use 1 to 4")
			}
			if w.Mode != "detection" && w.Mode != "prevention" {
				add(path+".waf.mode", "choose detection (watch) or prevention (block)")
			}
			if w.AnomalyThreshold < 1 || w.AnomalyThreshold > 100 {
				add(path+".waf.anomaly_threshold", "use 1 to 100")
			}
			if _, err := waf.Directives(w); err != nil {
				add(path+".waf.exclusions", "%s", err.Error())
			}
		case config.NodeGeo:
			if n.Geo == nil {
				add(path+".geo", "a countries step needs its lists")
				break
			}
			g := *n.Geo
			if g.Mode != "block" && g.Mode != "allow" {
				add(path+".geo.mode", "choose block (these stay out) or allow (only these come in)")
			}
			if g.Mode == "allow" && len(g.Country) == 0 {
				add(path+".geo.block_countries", "list the countries that may come in")
			}
			for _, c := range g.Country {
				if !countryRe.MatchString(strings.TrimSpace(c)) {
					add(path+".geo.block_countries", "%q is not a two-letter country code", c)
				}
			}
			for _, a := range g.ASN {
				if !asnRe.MatchString(strings.TrimSpace(a)) {
					add(path+".geo.block_asn", "%q is not a network number, like AS13335", a)
				}
			}
			addIPs(path+".geo.allow_ips", g.AllowIP)
		case config.NodeClean, config.NodeCompress:
		case config.NodeBan:
			addIPs(path+".allow_ips", n.AllowIPs)
			for _, p := range n.BanPaths {
				if !strings.HasPrefix(p, "/") {
					add(path+".ban_paths", "%q: a path starts with /, like /.env or /admin*", p)
				}
			}
			if n.BanMinutes < 0 || n.BanMinutes > config.BanMaxMinutes {
				add(path+".ban_minutes", "use 1 minute to 7 days (0 = %d minutes)", config.BanDefaultMinutes)
			}
			if n.BanTarpitSec < 0 || n.BanTarpitSec > config.BanMaxTarpitSec {
				add(path+".ban_tarpit_sec", "use 0 to %d seconds", config.BanMaxTarpitSec)
			}
			if n.BanStrikes < 0 || n.BanStrikes > 1000 {
				add(path+".ban_strikes", "use 0 (off) to 1000 refused answers a minute")
			}
		case config.NodeCORS:
			if len(n.CORSOrigins) == 0 {
				add(path+".cors_origins", "name the origins that may call, like https://app.example.com")
			}
			for _, o := range n.CORSOrigins {
				o = strings.TrimSpace(o)
				if o == "*" {
					if n.CORSCredentials {
						add(path+".cors_credentials", "cookies can't go to every origin: name them one by one")
					}
					continue
				}
				u, err := url.Parse(strings.Replace(o, "://*.", "://", 1))
				bare := err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && (u.Path == "" || u.Path == "/") && u.RawQuery == "" && u.User == nil
				if !bare {
					add(path+".cors_origins", "%q: write an origin like https://app.example.com (or https://*.example.com)", o)
				}
			}
			for _, m := range n.CORSMethods {
				if !headerName.MatchString(m) {
					add(path+".cors_methods", "%q is not a method", m)
				}
			}
			for _, h := range n.CORSHeaders {
				if !headerName.MatchString(h) {
					add(path+".cors_headers", "%q is not a header name", h)
				}
			}
			if n.CORSMaxAge < 0 || n.CORSMaxAge > 86400 {
				add(path+".cors_max_age_s", "use 0 to 86400 seconds")
			}
		case config.NodeBodyLimit:
			if n.MaxBodyKB < 1 || n.MaxBodyKB > 10*1024*1024 {
				add(path+".max_body_kb", "use 1 KB or more (up to 10 GB)")
			}
		case config.NodeMaintenance:
			addIPs(path+".allow_ips", n.AllowIPs)
		case config.NodeWaitroom:
			if n.MaxActive < 1 || n.MaxActive > 1000000 {
				add(path+".max_active", "use 1 or more visitors at once")
			}
		case config.NodeAllow:
			if len(n.AllowIPs) == 0 {
				add(path+".allow_ips", "list at least one address: nobody would get in")
			}
			addIPs(path+".allow_ips", n.AllowIPs)
		case config.NodeImages:
			if n.MaxWidth < 0 || n.MaxWidth > 8000 {
				add(path+".max_width", "0 to 8000 pixels")
			}
			if n.Quality < 0 || n.Quality > 100 {
				add(path+".quality", "1 to 100")
			}
		case config.NodeAlert:
			switch n.AlertVia {
			case "", "webhook", "discord":
				if u, err := url.Parse(n.Address); err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
					add(path+".address", "paste the full webhook address")
				}
			case "telegram":
				if n.Secret == "" && !n.HasSecret {
					add(path+".secret", "paste the bot token")
				}
				if n.ChatID == "" {
					add(path+".chat_id", "write the chat id")
				}
			default:
				add(path+".alert_via", "one of webhook, discord, telegram")
			}
			if n.ErrorPercent < 0 || n.ErrorPercent > 100 {
				add(path+".error_percent", "0 to 100")
			}
		case config.NodeForwardAuth:
			if u, err := url.Parse(n.Address); err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
				add(path+".address", "write the full http:// or https:// address to ask")
			}
		case config.NodeClientCert:
			if !x509.NewCertPool().AppendCertsFromPEM([]byte(n.CAPEM)) {
				add(path+".ca_pem", "paste the certificate of your CA, in PEM (-----BEGIN CERTIFICATE-----)")
			}
		case config.NodeStatic:
			if c, err := files.Clean(n.Folder); err != nil || c == "" {
				add(path+".folder", "pick a folder from Files")
			}
		case config.NodeQueue:
			if n.MaxActive < 1 || n.MaxActive > 100000 {
				add(path+".max_active", "use 1 to 100000")
			}
			if n.TimeoutMs < 0 || n.TimeoutMs > 60000 {
				add(path+".timeout_ms", "wait at most 60 seconds")
			}
		case config.NodeSigned, config.NodeWebhook:
			if n.Secret == "" && !n.HasSecret {
				add(path+".secret", "set the key")
			} else if n.Kind == config.NodeSigned && n.Secret != "" && len(n.Secret) < 16 {
				add(path+".secret", "use at least 16 characters")
			}
			if n.Kind == config.NodeWebhook {
				switch n.Scheme {
				case "github", "stripe", "midtrans":
				case "hmac":
					if strings.TrimSpace(n.SigHeader) == "" {
						add(path+".signature_header", "name the header that carries the signature")
					}
				default:
					add(path+".scheme", "pick GitHub, Stripe, Midtrans or a plain HMAC")
				}
			}
		case config.NodeQuery:
			for k := range n.SetQuery {
				if strings.TrimSpace(k) == "" {
					add(path+".set_query", "a parameter needs a name")
				}
			}
		case config.NodePort, config.NodeHTTPS, config.NodeSwitch, config.NodeTap, config.NodeBotCheck:
		case config.NodeFailover:
		case config.NodeMirror:
			if n.SampleRatePct < 0 || n.SampleRatePct > 100 {
				add(path+".sample_rate_pct", "use 0 to 100")
			}
		case config.NodeMock:
			if n.MockStatus < 100 || n.MockStatus > 599 {
				add(path+".mock_status", "use an HTTP status from 100 to 599")
			}
		case config.NodeChaos:
			if n.ErrorRatePct < 0 || n.ErrorRatePct > 100 {
				add(path+".error_rate_pct", "use 0 to 100")
			}
		case config.NodeRedirect:
			if u, err := url.Parse(n.RedirectURL); err != nil || !u.IsAbs() {
				add(path+".redirect_url", "write a full URL")
			}
			switch n.RedirectCode {
			case 301, 302, 307, 308:
			default:
				add(path+".redirect_code", "use 301, 302, 307 or 308")
			}
		case config.NodeTunnel:
			if !tunnelID.MatchString(n.TunnelID) {
				add(path+".tunnel_id", "use 3 to 64 lowercase letters, digits, dots, dashes or underscores, like tun_budi")
			}
		case config.NodeSplitter:
			switch n.StickyBy {
			case "", "ip", "cookie":
			default:
				add(path+".sticky_by", "use ip or cookie, or leave it empty")
			}
		default:
			add(path+".kind", "unknown kind %q", n.Kind)
		}
	}
	if routers != 1 {
		add("routes.nodes", "needs exactly one router, found %d", routers)
	}
	if e := g.Entry; e != "" {
		if n, ok := nodes[e]; !ok || n.Kind == config.NodeRouter || inner[e] {
			add("routes.entry", "the site's cable goes to a step that is not on its routes")
		}
	}

	// Steps straight off the router: a match there has one cable, a copy's one cable is the copy.
	offRouter := map[string]bool{}
	for _, e := range g.Edges {
		if f, ok := nodes[e.From]; ok && f.Kind == config.NodeRouter {
			offRouter[e.To] = true
		}
	}
	outs := map[string][]config.Edge{}
	for i, e := range g.Edges {
		path := fmt.Sprintf("routes.edges[%d]", i)
		from, okF := nodes[e.From]
		to, okT := nodes[e.To]
		switch {
		case okF && from.Kind == config.NodeCondition:
			// A condition's cables are its rules' and "else", one each.
			known := e.Branch == config.BranchElse
			for _, r := range from.Rules {
				known = known || r.ID == e.Branch
			}
			if !known {
				add(path+".branch", "a condition's cables belong to one of its rules, or to else")
			}
		case e.Branch == "":
		case e.Branch == config.BranchElse && okF && from.Kind == config.NodeMatch:
		case e.Branch == config.BranchCopy && okF && from.Kind == config.NodeMirror:
		case e.Branch == config.BranchCaught && okF && from.Kind == config.NodeBan:
		default:
			add(path+".branch", "%q: only a match has an else cable, a shadow copy a copy cable and a ban a caught cable", e.Branch)
		}
		if !okF || !okT {
			add(path, "connects a step that does not exist")
			continue
		}
		if inner[e.From] || inner[e.To] {
			add(path, "a step inside a condition has no cables: the condition's cable is its way on")
			continue
		}
		if to.Kind == config.NodeRouter && !oneWay(from.Kind) {
			add(path, "only a one-way step (a limit, a firewall, a login, …) can stand in front of the routes, not a %s", from.Kind)
		}
		isCopy := from.Kind == config.NodeMirror && (e.Branch == config.BranchCopy || offRouter[from.ID])
		if isCopy && to.Kind != config.NodeUpstream && to.Kind != config.NodeTunnel {
			add(path, "a shadow copy can go to a service, an address or a local tunnel, not a %s", to.Kind)
		}
		if from.Kind != config.NodeSplitter && e.Weight != nil {
			add(path+".weight", "only a traffic split has weights")
		}
		if e.Name != "" && from.Kind != config.NodeSwitch {
			add(path+".name", "only a switch names its cables")
		}
		if len([]rune(e.Name)) > 40 {
			add(path+".name", "keep it to 40 characters")
		}
		outs[e.From] = append(outs[e.From], e)
	}

	for id, n := range nodes {
		es := outs[id]
		if n.PassTo != "" {
			found := false
			for _, e := range es {
				found = found || e.ID == n.PassTo
			}
			if !found || n.Kind != config.NodeSplitter && n.Kind != config.NodeBalance {
				add("routes", "%s %q: switched off, it sends everything down one of its own cables (pass_to)", n.Kind, id)
			}
		}
		if n.Active != "" {
			found := false
			for _, e := range es {
				found = found || e.ID == n.Active
			}
			if !found || n.Kind != config.NodeSwitch {
				add("routes", "%s %q: the exit picked is not one of its own cables (active)", n.Kind, id)
			}
		}
		for _, t := range n.Schedule {
			own := false
			for _, e := range es {
				own = own || e.ID == t.Exit
			}
			switch {
			case n.Kind != config.NodeSwitch || !own:
				add("routes", "%s %q: a scheduled exit is not one of its own cables", n.Kind, id)
			case !clockRe.MatchString(t.From) || !clockRe.MatchString(t.To) || t.From == t.To:
				add("routes", "%s %q: write each scheduled time as HH:MM, a start and a different end", n.Kind, id)
			}
			for _, d := range t.Days {
				if d < 0 || d > 6 {
					add("routes", "%s %q: days are 0 (Sunday) to 6 (Saturday)", n.Kind, id)
					break
				}
			}
		}
		if n.Kind == config.NodeSwitch && n.TZ != "" {
			if _, err := time.LoadLocation(n.TZ); err != nil {
				add("routes", "%s %q: %q is not a time zone like Asia/Jakarta", n.Kind, id, n.TZ)
			}
		}
		switch n.Kind {
		case config.NodeUpstream, config.NodeMock, config.NodeRedirect, config.NodeTunnel, config.NodeStatic:
			if len(es) > 0 {
				add("routes", "%s %q is an end point and can't send traffic on", n.Kind, id)
			}
		case config.NodeBan:
			plain, caught := 0, 0
			for _, e := range es {
				if e.Branch == config.BranchCaught {
					caught++
				} else {
					plain++
				}
			}
			if plain > 1 || caught > 1 {
				add("routes", "ban %q has one plain cable and one caught cable at most", id)
			}
		case config.NodeMatch, config.NodeMirror:
			// Off the router: one cable. Further along: two at most, one plain and one branch.
			if offRouter[id] {
				if len(es) > 1 {
					add("routes", "%s %q straight off the site can send to one step only", n.Kind, id)
				}
				for _, e := range es {
					if n.Kind == config.NodeMatch && e.Branch == config.BranchElse {
						add("routes", "match %q straight off the site has no else cable: the site's everyday route is its else", id)
					}
				}
				break
			}
			plain, branched := 0, 0
			for _, e := range es {
				if e.Branch == "" {
					plain++
				} else {
					branched++
				}
			}
			if plain > 1 || branched > 1 {
				add("routes", "%s %q has one cable of each kind at most", n.Kind, id)
			}
		case config.NodeChaos, config.NodeRewrite, config.NodeHeaders, config.NodeBodyRewrite, config.NodeRetry,
			config.NodeLimit, config.NodeLogin, config.NodeCache, config.NodeMaintenance, config.NodeWaitroom,
			config.NodeFirewall, config.NodeGeo, config.NodeClean, config.NodePort,
			config.NodeCORS, config.NodeBodyLimit, config.NodeCompress, config.NodeHTTPS,
			config.NodeAllow, config.NodeQuery, config.NodeSigned, config.NodeWebhook, config.NodeQueue,
			config.NodeForwardAuth, config.NodeClientCert, config.NodeTap, config.NodeAlert, config.NodeBotCheck, config.NodeImages:
			if len(es) > 1 {
				add("routes", "%s %q can send to one step only", n.Kind, id)
			}
		case config.NodeCondition:
			seen := map[string]bool{}
			for _, e := range es {
				if seen[e.Branch] {
					add("routes", "condition %q has one cable per rule", id)
				}
				seen[e.Branch] = true
			}
		case config.NodeSplitter:
			if c := nodes[id].Canary; c != "" && (len(es) != 2 || es[0].ID != c && es[1].ID != c) {
				add("routes", "the canary of split %q needs exactly two branches: the old and the new", id)
			}
			sum := 0
			for _, e := range es {
				if e.Weight == nil {
					add("routes", "every branch of split %q needs a weight", id)
					continue
				}
				if *e.Weight < 0 || *e.Weight > 100 {
					add("routes", "weights on split %q must be 0 to 100", id)
				}
				sum += *e.Weight
			}
			if len(es) > 0 && sum != 100 {
				add("routes", "weights on split %q add up to %d%%, not 100%%", id, sum)
			}
		}
	}

	if cyc := findCycle(nodes, outs); cyc != "" {
		add("routes", "traffic would loop through %s", cyc)
		return out
	}

	// HTTPS happens before a request is read, so one step says it, and not one that only some
	// requests reach after the router.
	after := map[string]bool{}
	var walk func(id string)
	walk = func(id string) {
		for _, e := range outs[id] {
			if !after[e.To] {
				after[e.To] = true
				walk(e.To)
			}
		}
	}
	secured := 0
	for _, n := range g.Nodes {
		if n.Kind == config.NodeRouter {
			walk(n.ID)
		}
	}
	for _, n := range g.Nodes {
		if n.Kind != config.NodeHTTPS {
			continue
		}
		secured++
		if after[n.ID] {
			add("routes", "HTTPS is for the whole site: put its step in front of the routes")
		}
	}
	if secured > 1 {
		add("routes", "a site has one HTTPS step")
	}

	// The steps in front of the router are one line: every request passes each of them once.
	ins := map[string]int{}
	for _, e := range g.Edges {
		ins[e.To]++
	}
	for _, n := range g.Nodes {
		if n.Kind == config.NodeRouter && ins[n.ID] > 1 {
			add("routes", "only one step can hand requests to the router")
		}
	}
	for _, id := range g.Front() {
		if ins[id] > 1 {
			add("routes", "step %q in front of the routes has %d ways in: the steps there are one line", id, ins[id])
		}
	}
	return out
}

var (
	headerName = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
	countryRe  = regexp.MustCompile(`^[A-Za-z]{2}$`)
	asnRe      = regexp.MustCompile(`^(?i)AS\d{1,10}$`)
	clockRe    = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
)

// reservedHeader: headers the edge sets or relies on; a headers step may not touch them.
func reservedHeader(h string) bool {
	switch strings.ToLower(h) {
	case "host", "content-length", "transfer-encoding", "connection", "ayana-ray", "ayana-hop", "ayana-test", "ayana-mirror",
		"x-forwarded-for", "x-real-ip", "x-forwarded-proto", "x-forwarded-host":
		return true
	}
	return false
}

func keys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func ipOrCIDR(s string) bool {
	s = strings.TrimSpace(s)
	if net.ParseIP(s) != nil {
		return true
	}
	_, _, err := net.ParseCIDR(s)
	return err == nil
}

// list splits a comma-separated field, dropping blanks.
func list(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// bodyRewrite checks a body rewrite step: rules that compile, sane limits. Paths are suffixes.
func bodyRewrite(n config.Node) []Problem {
	var out []Problem
	add := func(p, m string) { out = append(out, Problem{p, m}) }
	if len(n.BodyRules) == 0 && n.LocationFrom == "" {
		add(".body_rules", "add at least one rule to find and replace")
	}
	if len(n.BodyRules) > config.BodyRulesLimit {
		add(".body_rules", fmt.Sprintf("use at most %d rules", config.BodyRulesLimit))
	}
	for i, r := range n.BodyRules {
		p := fmt.Sprintf(".body_rules[%d]", i)
		if r.Find == "" {
			add(p+".find", "write what to find")
			continue
		}
		if r.Regex {
			if _, err := config.CompileBodyRule(r); err != nil {
				add(p+".find", "this regex does not compile: "+err.Error())
			}
		}
	}
	if n.BodyMaxKB < 0 || n.BodyMaxKB > config.BodyMaxKBLimit {
		add(".body_max_kb", fmt.Sprintf("use 1 to %d KB (0 = %d)", config.BodyMaxKBLimit, config.BodyMaxKBDefault))
	}
	for _, t := range n.BodyTypes {
		if !strings.Contains(t, "/") {
			add(".body_types", fmt.Sprintf("%q is not a media type, like text/html", t))
		}
	}
	if (n.LocationFrom == "") != (n.LocationTo == "") {
		add(".location_to", "redirects and cookies need both: what they start with and what it becomes")
	}
	return out
}

// match checks one match step for what it compares. Paths in Problems are suffixes.
func match(n config.Node) []Problem {
	var out []Problem
	add := func(p, m string) { out = append(out, Problem{p, m}) }
	switch n.MatchOn {
	case "", config.MatchHeader:
		if n.Header == "" || n.Value == "" {
			add("", "a header match needs a header and a value")
		}
	case config.MatchPath:
		ps := list(n.Value)
		if len(ps) == 0 {
			add(".value", "write at least one path, like /api")
		}
		for _, p := range ps {
			if !strings.HasPrefix(p, "/") {
				add(".value", fmt.Sprintf("%q: paths start with /", p))
			}
		}
	case config.MatchMethod:
		ms := list(n.Value)
		if len(ms) == 0 {
			add(".value", "pick at least one method")
		}
		for _, m := range ms {
			switch strings.ToUpper(m) {
			case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
			default:
				add(".value", fmt.Sprintf("%q is not a method", m))
			}
		}
	case config.MatchQuery:
		if strings.TrimSpace(n.Header) == "" {
			add(".header", "write the query parameter, like preview")
		}
	case config.MatchIP:
		ips := list(n.Value)
		if len(ips) == 0 {
			add(".value", "write at least one address or range")
		}
		for _, ip := range ips {
			if !ipOrCIDR(ip) {
				add(".value", fmt.Sprintf("%q is not an address or a range like 10.0.0.0/8", ip))
			}
		}
	case config.MatchCountry:
		cs := list(n.Value)
		if len(cs) == 0 {
			add(".value", "write at least one country code, like ID")
		}
		for _, c := range cs {
			if !countryRe.MatchString(c) {
				add(".value", fmt.Sprintf("%q is not a two-letter country code", c))
			}
		}
	case config.MatchSchedule:
		if !clockRe.MatchString(n.TimeFrom) || !clockRe.MatchString(n.TimeTo) {
			add(".time_from", "write both times as HH:MM, like 09:00 and 17:00")
		} else if n.TimeFrom == n.TimeTo {
			add(".time_to", "the window starts and ends at the same time")
		}
		for _, d := range n.Days {
			if d < 0 || d > 6 {
				add(".days", "days are 0 (Sunday) to 6 (Saturday)")
				break
			}
		}
		if n.TZ != "" {
			if _, err := time.LoadLocation(n.TZ); err != nil {
				add(".tz", fmt.Sprintf("%q is not a time zone, like Asia/Jakarta", n.TZ))
			}
		}
	case config.MatchOrigin:
		kinds := list(n.Value)
		if len(kinds) == 0 {
			add(".value", "pick where it comes from")
		}
		has := func(kind string) bool {
			return slices.ContainsFunc(kinds, func(k string) bool { return strings.EqualFold(k, kind) })
		}
		for _, k := range kinds {
			switch strings.ToLower(k) {
			case config.OriginTunnel, config.OriginLAN, config.OriginLocal, config.OriginInternet, config.OriginAddress:
			default:
				add(".value", fmt.Sprintf("%q: use tunnel, lan, local, internet or address", k))
			}
		}
		for _, ip := range n.ConnFrom {
			if !ipOrCIDR(ip) {
				add(".conn_from", fmt.Sprintf("%q is not an address or a range like 10.0.1.0/24", ip))
			}
		}
		if has(config.OriginAddress) && len(n.ConnFrom) == 0 {
			add(".conn_from", "write the addresses it connects from")
		}
		if !has(config.OriginAddress) && len(n.ConnFrom) > 0 {
			add(".conn_from", "these addresses go with “from specific addresses”: pick it, or leave them empty")
		}
		for _, ip := range n.TunnelFrom {
			if !ipOrCIDR(ip) {
				add(".tunnel_from", fmt.Sprintf("%q is not an address or a range like 10.0.1.0/24", ip))
			}
		}
		if len(n.TunnelFrom) > 0 && !has(config.OriginTunnel) {
			add(".tunnel_from", "these addresses go with “a tunnel or proxy”: pick it, or leave them empty")
		}
	default:
		add(".match_on", "use header, path, method, query, ip, country, schedule or origin")
	}
	return out
}

func findCycle(nodes map[string]config.Node, outs map[string][]config.Edge) string {
	const (
		white = iota
		grey
		black
	)
	color := map[string]int{}
	var stack []string
	var walk func(id string) string
	walk = func(id string) string {
		color[id] = grey
		stack = append(stack, id)
		for _, e := range outs[id] {
			switch color[e.To] {
			case grey:
				return strings.Join(append(stack, e.To), " → ")
			case white:
				if c := walk(e.To); c != "" {
					return c
				}
			}
		}
		stack = stack[:len(stack)-1]
		color[id] = black
		return ""
	}
	for id := range nodes {
		if color[id] == white {
			if c := walk(id); c != "" {
				return c
			}
		}
	}
	return ""
}

// Service checks a service before it is stored.
func Service(s config.Service) []Problem {
	var out []Problem
	if !regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{1,40}$`).MatchString(s.Name) {
		out = append(out, Problem{"name", "use 2 to 40 letters, digits, dashes or dots"})
	}
	if u, err := url.Parse(s.URL); err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		out = append(out, Problem{"url", "write a full http:// or https:// address"})
	}
	if !strings.HasPrefix(s.HealthPath, "/") {
		out = append(out, Problem{"health_path", "paths start with /"})
	}
	if s.IntervalS < 1 || s.IntervalS > 300 {
		out = append(out, Problem{"interval_s", "use 1 to 300 seconds"})
	}
	if s.TimeoutS < 1 || s.TimeoutS >= s.IntervalS {
		out = append(out, Problem{"timeout_s", "at least 1 s, and shorter than the interval"})
	}
	return out
}
