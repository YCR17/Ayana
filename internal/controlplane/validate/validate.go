package validate

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"

	"ayana/internal/dataplane/waf"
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

	if !SiteAddress(d.Host) {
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

func routes(g config.RouteGraph, serviceIDs map[string]bool) []Problem {
	var out []Problem
	add := func(path, format string, a ...any) { out = append(out, Problem{path, fmt.Sprintf(format, a...)}) }

	nodes := map[string]config.Node{}
	routers := 0
	for i, n := range g.Nodes {
		path := fmt.Sprintf("routes.nodes[%d]", i)
		if n.ID == "" {
			add(path+".id", "missing")
			continue
		}
		if _, dup := nodes[n.ID]; dup {
			add(path+".id", "%q is used twice", n.ID)
		}
		nodes[n.ID] = n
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
		case config.NodeLogin:
			if strings.TrimSpace(n.LoginUser) == "" || strings.ContainsAny(n.LoginUser, ":") {
				add(path+".login_user", "write a username, without a colon")
			}
			if n.LoginHash == "" && n.LoginPassword == "" {
				add(path+".login_password", "set a password")
			} else if n.LoginPassword != "" && len(n.LoginPassword) < 8 {
				add(path+".login_password", "use at least 8 characters")
			}
		case config.NodeCache:
			if n.CacheTTLS < 1 || n.CacheTTLS > 86400*7 {
				add(path+".cache_ttl_s", "use 1 second to 7 days")
			}
		case config.NodeMaintenance:
			for _, ip := range n.AllowIPs {
				if !ipOrCIDR(ip) {
					add(path+".allow_ips", "%q is not an address or a range like 10.0.0.0/8", ip)
				}
			}
		case config.NodeWaitroom:
			if n.MaxActive < 1 || n.MaxActive > 1000000 {
				add(path+".max_active", "use 1 or more visitors at once")
			}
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
		default:
			add(path+".kind", "unknown kind %q", n.Kind)
		}
	}
	if routers != 1 {
		add("routes.nodes", "needs exactly one router, found %d", routers)
	}

	outs := map[string][]config.Edge{}
	for i, e := range g.Edges {
		path := fmt.Sprintf("routes.edges[%d]", i)
		from, okF := nodes[e.From]
		to, okT := nodes[e.To]
		if !okF || !okT {
			add(path, "connects a step that does not exist")
			continue
		}
		if to.Kind == config.NodeRouter {
			add(path, "nothing can send traffic into the router")
		}
		if from.Kind == config.NodeMirror && to.Kind != config.NodeUpstream && to.Kind != config.NodeTunnel {
			add(path, "a shadow copy can go to a service, an address or a local tunnel, not a %s", to.Kind)
		}
		if from.Kind != config.NodeSplitter && e.Weight != nil {
			add(path+".weight", "only a traffic split has weights")
		}
		outs[e.From] = append(outs[e.From], e)
	}

	for id, n := range nodes {
		es := outs[id]
		switch n.Kind {
		case config.NodeUpstream, config.NodeMock, config.NodeRedirect, config.NodeTunnel:
			if len(es) > 0 {
				add("routes", "%s %q is an end point and can't send traffic on", n.Kind, id)
			}
		case config.NodeMatch, config.NodeMirror, config.NodeChaos, config.NodeRewrite, config.NodeHeaders, config.NodeBodyRewrite, config.NodeRetry,
			config.NodeLimit, config.NodeLogin, config.NodeCache, config.NodeMaintenance, config.NodeWaitroom:
			if len(es) > 1 {
				add("routes", "%s %q can send to one step only", n.Kind, id)
			}
		case config.NodeSplitter:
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
	}
	return out
}

var (
	headerName = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
	countryRe  = regexp.MustCompile(`^[A-Za-z]{2}$`)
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
	default:
		add(".match_on", "use header, path, method, query, ip, country or schedule")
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
