# Ayana

**A self-hosted reverse proxy, edge firewall and visual traffic router in one binary.**

Ayana sits in front of your services. It terminates HTTPS, filters attacks with the OWASP Core
Rule Set, cleans up error responses before visitors see them, and routes every site to the
right service. You draw those routes on a live map: canary splits, header matches, shadow
copies, faults, fixed responses and developer tunnels. Route changes swap in memory, with no
reloads and no dropped requests.

```text
Visitors ─▶ HTTPS (Caddy) ─▶ Limit ─▶ Countries ─▶ Firewall (Coraza + OWASP CRS) ─▶ Login ─▶ Cache
                                                                                              │
                         ┌────────────────────────────────────────────────────────────────────┘
                         ▼
                 In-memory router ──▶ split 80/20 ──▶ abc-1 / abc-2   (draining, retry, breaker)
                         ├──▶ X-Dev-Route: budi ──▶ local tunnel tun_budi (ayana link)
                         ├──▶ shadow copy ──▶ abc-next             (answers thrown away)
                         └──▶ fixed response / redirect / fault
                                                     │
                 Error cleaner (mask, allowlist, rewrite) ◀─┘ ──▶ Visitors
```

## What it does

**Routing**
- Sites answer on a domain, `*.wildcard`, an IP or `host:port`, reached directly, through a
  tunnel such as cloudflared, or only on your network.
- Weighted splits for canary and blue-green, header and cookie matches, async shadow copies,
  fixed responses, redirects and fault injection.
- Every change swaps the routing table atomically, so the WAF and TLS never reload.
- Connection draining, passive retry of 502/503/504 on another branch, and circuit breakers
  with half-open probes. Each service gets active health checks.
- Behind cloudflared or a load balancer, Ayana reads the real visitor IP, scheme and host,
  but only from proxies you trust. It warns when a tunnel rewrites `Host` to `localhost`.

**Security**
- HTTPS through embedded [Caddy](https://caddyserver.com): automatic Let's Encrypt and ZeroSSL
  certificates, a local CA for IPs and LAN names, wildcard certificates over Cloudflare DNS,
  your own PEM files, HTTP/2 and HTTP/3.
- [Coraza](https://coraza.io) with the [OWASP CRS](https://coreruleset.org) per site, in
  Watch (log only) or Block mode, with paranoia levels and "allow for this endpoint only"
  exceptions. The firewall shows each matched payload with the matching part highlighted.
- Rate limits per IP, API key or header; a filter by country and network (ASN); and a login
  wall per site using passwords (bcrypt), API keys, or JWTs checked against the issuer's JWKS.
- The error cleaner rewrites, masks or allowlists JSON error bodies, and hides card numbers,
  tokens and personal data. The original body stays on the edge under its ray ID.
- An edge cache for GET with request coalescing, so many identical requests make one call to
  the service.

**Dashboard**
- **Topology:** one live map of every site, step and service. Draw cables, drag a cable's end
  to move traffic, right-click to add steps, and see requests per second, p95 and errors on
  every cable. Changes are saved together, positions included.
- **History:** every change to the edge becomes a snapshot. You can preview it, roll back
  with one click, download a backup and restore it with a diff first.
- **Requests:** a live inspector shows the raw and cleaned responses side by side. It can
  replay a request to another service and copy it as cURL, fetch or Go.
- **Accounts:** users sign in with a username or email and a password. Each person can see
  where they're signed in and create personal API tokens.

**Developers**
- `ayana link -edge edge.example.com -tunnel tun_budi -port 3000` connects a local tunnel to
  the app on port 3000, wherever it runs. In Topology a site can then send all its traffic
  through it, only requests tagged
  `X-Dev-Route: budi`, or a shadow copy of real traffic while visitors keep the normal route.

The folder layout is in [`docs/STRUCTURE.md`](docs/STRUCTURE.md).

## Quick start

You need Go 1.26+, Node.js 22+ and pnpm.

```bash
# The engine: a demo with two sample backends and sample sites
# (add -demo-traffic for a steady stream of made-up requests that fills the charts)
go build -o bin/ayana ./cmd/ayana
./bin/ayana -demo

# The dashboard, in another terminal
cp apps/dashboard/.env.example apps/dashboard/.env.local
pnpm install
pnpm dev                       # http://localhost:3000
```

The first time you open the dashboard it asks you to create an account; that is the only
required step. After that, every API call needs a signed-in user or a personal API token.

Try the demo sites:

```bash
curl -H "Host: app.localhost" http://127.0.0.1:8080/api/products
curl -H "Host: app.localhost" -H "X-Dev-Route: budi" http://127.0.0.1:8080/
```

Leave `NEXT_PUBLIC_API_URL` empty in `.env.local` to run the dashboard on built-in sample data,
with no engine at all.

## Running it for real

```bash
./bin/ayana -proxy :80 -https :443 -acme-email ops@example.com -db /var/lib/ayana/ayana.db
```

| Flag | Default | What it does |
| :--- | :--- | :--- |
| `-proxy` | `:8080` | Where visitors connect over HTTP (and ACME HTTP challenges when `-https` is on) |
| `-https` | empty | Where visitors connect over HTTPS and HTTP/3, e.g. `:443`. Empty means plain HTTP only |
| `-acme-email` | empty | Email for the Let's Encrypt / ZeroSSL account; also turns on ZeroSSL as a second CA |
| `-data` | `ayana-data` next to `-db` | Certificates, ACME accounts and the local CA. Keep it private |
| `-admin` | `127.0.0.1:9090` | The dashboard API. Keep it private |
| `-db` | `ayana.db` | SQLite database (WAL) |
| `-buffer` | `10000` | Requests kept in memory for the Requests view |
| `-origins` | `http://localhost:3000,http://127.0.0.1:3000` | Dashboard origins allowed to call the API |
| `-trusted-proxies` | `127.0.0.0/8,::1` | Proxies whose `X-Forwarded-*` and `CF-*` headers are believed |
| `-geoip-country` | empty | A [DB-IP Lite](https://db-ip.com/db/lite.php) country CSV (`.csv` or `.csv.gz`) for the country filter |
| `-geoip-asn` | empty | A DB-IP Lite ASN CSV for blocking networks such as data centres |
| `-demo` | `false` | Two sample backends and sample sites in an empty database |
| `-demo-traffic` | `false` | With `-demo`: a steady stream of made-up requests to the sample sites |
| `-public-ip` | this machine's public addresses | Addresses visitors reach this edge on, for DNS records and the DNS check; set it behind NAT |

Every flag can also be set with an environment variable: `AYANA_` and the flag name in
capitals, with `-` as `_` (`-acme-email` is `AYANA_ACME_EMAIL`, `-public-ip` is
`AYANA_PUBLIC_IP`). A flag on the command line wins over its variable.

| Environment | What it does |
| :--- | :--- |
| `AYANA_TOKEN` | A master key for the API (`Authorization: Bearer …`), for automation. People should sign in instead |

## Running on Docker

```bash
cp .env.example .env                   # every setting, with what it does
docker network create dokploy-network  # once; Dokploy already has it
docker compose up -d --build
```

This starts two containers: `ayana` (the engine) and `dashboard`. The database, certificates
and the local CA live in the `ayana-data` volume.

Nothing is published on the host. Both containers join the existing `dokploy-network`
(Dokploy has it; elsewhere create it once as above), and whatever is in front, Dokploy's
Traefik or cloudflared, reaches them there by name:

| Inside dokploy-network | What | Give it a domain like |
| :--- | :--- | :--- |
| `ayana:80` | Visitors, for every site you add | `shop.example.com`, … |
| `ayana-dashboard:3000` | The dashboard | `ayana.example.com` |

The API (`ayana:9090`) needs no domain: browsers call `/edge-api` on the dashboard, and the
dashboard passes those calls, live updates included, to the engine over the network. So
nothing but the dashboard faces the internet, and there is no CORS to set up.

In Dokploy, add those domains to the `ayana` and `dashboard` services (or as cloudflared
public hostnames), then set in `.env`:

- `AYANA_TRUSTED_PROXIES`: the subnet of `dokploy-network` (`docker network inspect
  dokploy-network`), so the real IPs of visitors (and of people signing in, through the
  dashboard) are believed from Traefik, Cloudflare and the dashboard.
- `AYANA_PUBLIC_IP`: the server's public address, for the DNS records the dashboard shows.

Then open the dashboard and create the first account. If it can't reach the engine, the
sign-in page says so and why, instead of showing a form. `AYANA_HTTPS` stays empty: the proxy in
front does HTTPS, and Ayana redirecting to HTTPS behind it would loop.

Other containers on `dokploy-network` reach Ayana as `ayana` and the dashboard as
`ayana-dashboard` (`AYANA_ALIAS`, `DASHBOARD_ALIAS`), and Ayana reaches them by their names.
To take visitors straight on this host instead of through a proxy, uncomment the `ports`
blocks in `docker-compose.yml` and set `AYANA_HTTPS=:443` and `AYANA_ACME_EMAIL`. To reach
services on the Docker host itself, uncomment `extra_hosts` and use
`http://host.docker.internal:PORT`.

**Behind cloudflared.** Point the tunnel at Ayana's HTTP port and leave `httpHostHeader`
unset, so the public name reaches Ayana:

```yaml
ingress:
  - hostname: shop.example.com
    service: http://localhost:8080
  - service: http_status:404
```

Visitors' real IPs come from `CF-Connecting-IP`, and their country from `CF-IPCountry`, so the
country filter works without a GeoIP file.

**Testing HTTPS locally:**

```bash
./bin/ayana -demo -https 127.0.0.1:8443
curl --cacert bin/ayana-data/pki/authorities/local/root.crt \
     --resolve app.localhost:8443:127.0.0.1 https://app.localhost:8443/
```

## Local tunnels for developers

1. In Topology, add a **Local tunnel** step to a site and connect it from a header match such
   as `X-Dev-Route: budi`.
2. In the dashboard, create a personal API token under **Profile → Personal API tokens**.
3. On your machine:

```bash
go build -o ayana-cli ./cmd/ayana-cli
ayana-cli link --edge https://edge.example.com --token ayt_… --tag budi --port 3000
```

Requests with `X-Dev-Route: budi` now reach `localhost:3000`, and everyone else is untouched.
The CLI reconnects by itself when the edge restarts.

## API

The dashboard uses the same REST and WebSocket API you can script against. It is described in
[`api/openapi.yaml`](api/openapi.yaml). Example:

```bash
curl -H "Authorization: Bearer ayt_…" http://127.0.0.1:9090/v1/domains
```

## Development

```bash
go vet ./... && go test ./...                 # engine
pnpm --filter dashboard lint                  # dashboard lint
cd apps/dashboard && npx tsc --noEmit         # dashboard types
```

## Status

Working today: everything listed above. Next: cluster mode (PostgreSQL, Redis and ClickHouse),
Docker service discovery (its dashboard screens exist but are hidden), auto-ephemeral preview URLs,
and alert delivery. The Alerts, Certificates, Routing defaults and Storage settings pages are
screens only for now.

## License

Ayana is licensed under the [Apache License 2.0](LICENSE). See [`NOTICE`](NOTICE).

It builds on many open-source projects; they and their licenses are credited in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
