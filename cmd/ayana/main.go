// Command ayana is the single binary that runs the data plane (in-memory router, upstream
// pool, Coraza WAF, sanitizer), optionally behind embedded Caddy for HTTPS, and the control
// plane (REST/WS API for the dashboard) together.
//
// Lite mode (default): SQLite (WAL) + in-memory ring buffer.
// Next rounds: GeoIP, cluster mode.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"ayana/internal/controlplane/api"
	"ayana/internal/dataplane/ingress"
	"ayana/internal/dataplane/router"
	"ayana/internal/dataplane/upstream"
	"ayana/internal/demo"
	"ayana/internal/files"
	"ayana/internal/store"
	"ayana/internal/telemetry"
	"ayana/internal/tunnel"
)

// version is "dev" for a build from a checkout; releases and the installer set it with
// -ldflags "-X main.version=v1.2.3". `ayana version` prints it, and the installer reads it to
// tell whether an update has anything new.
var version = "dev"

type options struct {
	proxy, https, admin, db, data, email string
	ring                                 int
	origins, trusted                     []string
	demo, demoTraffic                    bool
	geoCountry, geoASN                   string // extensions.go
	publicIPs                            []string
}

func main() {
	// Every flag can also come from an AYANA_* environment variable (containers, systemd);
	// a flag on the command line wins over its variable.
	var (
		proxyAddr = flag.String("proxy", envStr("AYANA_PROXY", ":8080"), "where visitors connect over plain HTTP (also ACME HTTP challenges when -https is on) [AYANA_PROXY]")
		httpsAddr = flag.String("https", envStr("AYANA_HTTPS", ""), "where visitors connect over HTTPS and HTTP/3, e.g. :443; empty serves plain HTTP only [AYANA_HTTPS]")
		email     = flag.String("acme-email", envStr("AYANA_ACME_EMAIL", ""), "email for the Let's Encrypt / ZeroSSL account (expiry notices); enables ZeroSSL as a second CA [AYANA_ACME_EMAIL]")
		dataDir   = flag.String("data", envStr("AYANA_DATA", ""), "where certificates, ACME accounts and the local CA live (default: ayana-data next to -db) [AYANA_DATA]")
		adminAddr = flag.String("admin", envStr("AYANA_ADMIN", "127.0.0.1:9090"), "where the dashboard API listens; keep it private [AYANA_ADMIN]")
		dbPath    = flag.String("db", envStr("AYANA_DB", "ayana.db"), "SQLite database file [AYANA_DB]")
		ring      = flag.Int("buffer", envInt("AYANA_BUFFER", 10000), "requests kept in memory for the Requests tab [AYANA_BUFFER]")
		origins   = flag.String("origins", envStr("AYANA_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"), "comma-separated dashboard origins allowed to call the API [AYANA_ORIGINS]")
		withDemo  = flag.Bool("demo", envBool("AYANA_DEMO", false), "start two demo backends and seed an empty database with sample sites [AYANA_DEMO]")
		demoLoad  = flag.Bool("demo-traffic", envBool("AYANA_DEMO_TRAFFIC", false), "with -demo: also send a steady stream of made-up requests to the sample sites, to fill the charts [AYANA_DEMO_TRAFFIC]")
		trusted   = flag.String("trusted-proxies", envStr("AYANA_TRUSTED_PROXIES", "127.0.0.0/8,::1"), "comma-separated addresses or CIDRs (cloudflared, a load balancer) whose X-Forwarded-*/CF-* headers are believed [AYANA_TRUSTED_PROXIES]")
		trustPriv = flag.Bool("trust-private-networks", envBool("AYANA_TRUST_PRIVATE", true), "also believe X-Forwarded-*/CF-* headers from proxies and tunnels on private networks (10.x, 172.16-31.x, 192.168.x, fc00::/7), such as the Docker network a tunnel or Traefik is on; set false to trust only -trusted-proxies [AYANA_TRUST_PRIVATE]")
		geoC      = flag.String("geoip-country", envStr("AYANA_GEOIP_COUNTRY", ""), "DB-IP Lite country CSV (.csv or .csv.gz) for the country filter; behind Cloudflare CF-IPCountry works without it [AYANA_GEOIP_COUNTRY]")
		geoA      = flag.String("geoip-asn", envStr("AYANA_GEOIP_ASN", ""), "DB-IP Lite ASN CSV (.csv or .csv.gz) for blocking networks such as data centres [AYANA_GEOIP_ASN]")
		publicIP  = flag.String("public-ip", envStr("AYANA_PUBLIC_IP", ""), "comma-separated public addresses visitors reach this edge on, for DNS records and the DNS check (default: this machine's public addresses; set it behind NAT or in a container) [AYANA_PUBLIC_IP]")
	)
	if len(os.Args) > 1 && (os.Args[1] == "version" || os.Args[1] == "-version" || os.Args[1] == "--version") {
		fmt.Printf("ayana %s %s/%s\n", version, runtime.GOOS, runtime.GOARCH)
		return
	}
	// `ayana link …` links this machine to an edge as a local tunnel, same as ayana-cli link.
	if len(os.Args) > 1 && os.Args[1] == "link" {
		os.Exit(tunnel.LinkCommand("ayana", os.Args[2:]))
	}
	flag.Parse()
	// Go's flag parsing stops at the first word that is not a flag and ignores the rest, so a
	// stray word would quietly start the edge with default settings. Refuse it instead.
	if flag.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "ayana: unexpected %q; ayana takes flags (ayana -h lists them) or: %s", flag.Arg(0), tunnel.LinkUsage("ayana"))
		os.Exit(2)
	}
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	o := options{
		proxy: *proxyAddr, https: *httpsAddr, admin: *adminAddr, db: *dbPath, data: *dataDir, email: *email,
		ring: *ring, origins: split(*origins), trusted: trustedProxies(split(*trusted), *trustPriv), demo: *withDemo, demoTraffic: *withDemo && *demoLoad,
		geoCountry: *geoC, geoASN: *geoA, publicIPs: split(*publicIP),
	}
	if o.data == "" {
		o.data = filepath.Join(filepath.Dir(o.db), "ayana-data")
	}
	if err := run(ctx, log, o); err != nil {
		log.Error("ayana stopped", "err", err)
		os.Exit(1)
	}
}

// privateNetworks are where a proxy or tunnel of yours lives: a Docker or Dokploy network, a
// LAN. Visitors on the internet never connect from them, so what such a hop says about who the
// visitor is can be believed, and the Requests and Security tabs show the visitor, not the tunnel.
var privateNetworks = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "fc00::/7", "fe80::/10"}

// trustedProxies is the list the edge believes: what was asked for, and unless switched off the
// private networks, without repeating an entry.
func trustedProxies(asked []string, withPrivate bool) []string {
	out := append([]string(nil), asked...)
	if withPrivate {
		out = append(out, privateNetworks...)
	}
	seen := map[string]bool{}
	list := out[:0]
	for _, e := range out {
		if !seen[e] {
			seen[e] = true
			list = append(list, e)
		}
	}
	return list
}

func envStr(name, def string) string {
	if v, ok := os.LookupEnv(name); ok {
		return strings.TrimSpace(v)
	}
	return def
}

func envInt(name string, def int) int {
	if v := envStr(name, ""); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
		fmt.Fprintf(os.Stderr, "ayana: %s=%q is not a number; using %d\n", name, v, def)
	}
	return def
}

func envBool(name string, def bool) bool {
	if v := envStr(name, ""); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
		fmt.Fprintf(os.Stderr, "ayana: %s=%q is not true or false; using %t\n", name, v, def)
	}
	return def
}

func split(s string) []string {
	out := []string{}
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func run(ctx context.Context, log *slog.Logger, o options) error {
	st, err := store.Open(o.db)
	if err != nil {
		return err
	}
	defer st.Close()

	if o.demo {
		abc1, abc2, err := demo.Backends(ctx, log)
		if err != nil {
			return err
		}
		if err := demo.Seed(ctx, st, abc1, abc2); err != nil {
			return err
		}
	}

	pool := upstream.NewPool()
	defer pool.Close()
	hub := telemetry.New(o.ring)
	rt := router.New(pool, hub)
	rt.SetTrusted(o.trusted)
	srv := &api.Server{Store: st, Router: rt, Pool: pool, Hub: hub, Token: os.Getenv("AYANA_TOKEN"), Origins: o.origins, Trusted: o.trusted, Log: log}
	// The file manager's folders, which static-files steps serve. Without them the edge still runs.
	if fs, err := files.Open(o.data); err != nil {
		log.Error("file storage is not available", "dir", o.data, "err", err)
	} else {
		defer fs.Close()
		srv.Files = fs
		rt.SetFiles(fs)
	}
	pub := o.publicIPs
	if len(pub) == 0 {
		pub = api.PublicAddresses()
	}
	srv.Info = api.SystemInfo{
		Started: time.Now().UTC(), HTTP: o.proxy, HTTPS: o.https, Admin: o.admin, DB: o.db, Data: o.data, Buffer: o.ring,
		ACMEEmail: o.email, TrustedProxies: o.trusted, Origins: o.origins, GeoIPCountry: o.geoCountry != "", GeoIPASN: o.geoASN != "",
		PublicIPs: pub,
	}
	if err := setupExtensions(log, st, rt, srv, o.geoCountry, o.geoASN); err != nil { // GeoIP and local tunnels
		return err
	}

	// With -https, Caddy owns both visitor ports: TLS, ACME and HTTP/3 in front of the router.
	var ing *ingress.Ingress
	if o.https != "" {
		if err := os.MkdirAll(o.data, 0o700); err != nil {
			return err
		}
		ing = ingress.New(ingress.Config{HTTPAddr: o.proxy, HTTPSAddr: o.https, DataDir: o.data, Email: o.email, Log: log}, rt)
		srv.Ingress = ing
		rt.ServeHTTPS(ing.HTTPSPort())
	}
	// Sites saved while their checks ran in front of every route get them as steps, for good.
	if err := srv.MoveChecksIntoSteps(ctx); err != nil {
		return err
	}
	if err := srv.Reload(ctx); err != nil {
		return err
	}
	if err := srv.StartTimeline(ctx); err != nil {
		return err
	}

	servers := []*http.Server{{Addr: o.admin, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}}
	if ing == nil {
		servers = append(servers, &http.Server{Addr: o.proxy, Handler: rt, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 120 * time.Second})
	} else if !ing.Running() {
		return errors.New("HTTPS could not start (see the error above); is another program using " + o.proxy + " or " + o.https + "?")
	}

	errs := make(chan error, len(servers))
	for _, s := range servers {
		ln, err := net.Listen("tcp", s.Addr)
		if err != nil {
			return err
		}
		go func(s *http.Server, ln net.Listener) {
			if err := s.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errs <- err
			}
		}(s, ln)
	}
	log.Info("ayana is up", "version", version, "http", o.proxy, "https", o.https, "api", "http://"+o.admin+"/v1", "db", o.db, "token", os.Getenv("AYANA_TOKEN") != "")
	if !strings.HasPrefix(o.admin, "127.0.0.1") && !strings.HasPrefix(o.admin, "localhost") && os.Getenv("AYANA_TOKEN") == "" {
		if has, err := st.HasUsers(ctx); err == nil && !has {
			log.Warn("the API listens beyond this machine and has no account yet: create the first one in the dashboard now, or whoever reaches " + o.admin + " first can")
		}
	}

	if o.demoTraffic {
		addr := o.proxy
		if strings.HasPrefix(addr, ":") {
			addr = "127.0.0.1" + addr
		}
		haddr := o.https
		if strings.HasPrefix(haddr, ":") {
			haddr = "127.0.0.1" + haddr
		}
		go demo.Traffic(ctx, addr, haddr, 25)
		log.Info("demo traffic", "to", "app.localhost and shop.localhost", "http", addr, "https", haddr)
	}

	select {
	case <-ctx.Done():
	case err := <-errs:
		return err
	}
	log.Info("shutting down; letting open requests finish")
	sctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for _, s := range servers {
		_ = s.Shutdown(sctx)
	}
	if ing != nil {
		return ing.Stop()
	}
	return nil
}
