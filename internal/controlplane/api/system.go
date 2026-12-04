package api

import (
	"context"
	"net"
	"net/http"
	"os"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"time"

	"ayana/internal/dataplane/upstream"
	"ayana/internal/tunnel"
)

/*
  What the edge really is and runs with, for Settings → General and the Add Site form:
  version, uptime, the addresses it listens on, the settings it was started with, and the
  public addresses visitors should reach (for DNS records and the DNS check).
*/

// SystemInfo is filled in by cmd/ayana from its flags.
type SystemInfo struct {
	Started        time.Time `json:"started_at"`
	HTTP           string    `json:"http"`
	HTTPS          string    `json:"https"`
	Admin          string    `json:"admin"`
	DB             string    `json:"db"`
	Data           string    `json:"data"`
	Buffer         int       `json:"buffer"`
	ACMEEmail      string    `json:"acme_email"`
	TrustedProxies []string  `json:"trusted_proxies"`
	Origins        []string  `json:"origins"`
	GeoIPCountry   bool      `json:"geoip_country"`
	GeoIPASN       bool      `json:"geoip_asn"`
	PublicIPs      []string  `json:"public_ips"` // from -public-ip, else this machine's public addresses
}

func version() (ver, commit string) {
	ver, commit = "dev", ""
	if bi, ok := debug.ReadBuildInfo(); ok {
		if bi.Main.Version != "" && bi.Main.Version != "(devel)" {
			ver = bi.Main.Version
		}
		for _, s := range bi.Settings {
			if s.Key == "vcs.revision" && len(s.Value) >= 7 {
				commit = s.Value[:7]
			}
		}
	}
	return ver, commit
}

// PublicAddresses lists this machine's addresses that the internet could reach: global
// unicast and not private. Behind NAT there are none; then -public-ip says it.
func PublicAddresses() []string {
	var out []string
	ifaces, _ := net.Interfaces()
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipn.IP
			if ip.IsGlobalUnicast() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() {
				out = append(out, ip.String())
			}
		}
	}
	sort.Strings(out)
	return out
}

func (s *Server) system(w http.ResponseWriter, r *http.Request) {
	ver, commit := version()
	info := s.Info
	if info.TrustedProxies == nil {
		info.TrustedProxies = s.Trusted
	}
	if info.PublicIPs == nil {
		info.PublicIPs = []string{}
	}
	sites, _ := s.Store.ListDomains(r.Context())
	svcs, _ := s.Store.ListServices(r.Context())
	host, _ := os.Hostname()
	up := time.Duration(0)
	if !info.Started.IsZero() {
		up = time.Since(info.Started).Round(time.Second)
	}
	reply(w, 200, map[string]any{
		"version":    ver,
		"commit":     commit,
		"go":         runtime.Version(),
		"os":         runtime.GOOS + "/" + runtime.GOARCH,
		"hostname":   host,
		"uptime_s":   int64(up.Seconds()),
		"sites":      len(sites),
		"services":   len(svcs),
		"https_on":   s.Ingress != nil,
		"master_key": s.Token != "",
		"config":     info,
		"limits": map[string]any{
			"connect_s":        int(upstream.ConnectTimeout.Seconds()),
			"first_byte_s":     int(upstream.ResponseHeaderTimeout.Seconds()),
			"idle_s":           int(upstream.IdleTimeout.Seconds()),
			"shutdown_s":       30,
			"tunnel_request_s": int(tunnel.RequestTimeout.Seconds()),
		},
	})
}

// dnsCheck looks a name up the way visitors' resolvers would, and says whether it reaches
// this edge. Behind a tunnel (cloudflared) the name points at the tunnel provider instead,
// which is right; the dashboard only offers this check for sites reached directly.
func (s *Server) dnsCheck(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Host string `json:"host"`
	}
	if !decode(w, r, &b) {
		return
	}
	host := strings.ToLower(strings.TrimSpace(b.Host))
	if i := strings.LastIndexByte(host, ':'); i > 0 && !strings.Contains(host[i:], "]") {
		host = host[:i]
	}
	host = strings.TrimPrefix(host, "*.")
	if host == "" || net.ParseIP(host) != nil {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Write a domain name; an IP address needs no DNS"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	res := net.Resolver{}
	cname, _ := res.LookupCNAME(ctx, host)
	addrs, err := res.LookupHost(ctx, host)
	out := map[string]any{"host": host, "addresses": []string{}, "cname": strings.TrimSuffix(cname, "."), "public_ips": s.Info.PublicIPs}
	if err != nil {
		out["error"] = err.Error()
		out["points_here"] = false
		reply(w, 200, out)
		return
	}
	sort.Strings(addrs)
	out["addresses"] = addrs
	here := false
	for _, a := range addrs {
		for _, p := range s.Info.PublicIPs {
			here = here || a == p
		}
	}
	out["points_here"] = here
	out["known_public_ip"] = len(s.Info.PublicIPs) > 0
	reply(w, 200, out)
}
