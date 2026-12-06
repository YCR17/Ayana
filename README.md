<div align="center">

# Ayana

**A self-hosted reverse proxy, edge firewall and visual traffic router, in one binary.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-1f2328)](LICENSE)
![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)
![Next.js 16](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-compose-2496ED?logo=docker&logoColor=white)

<img src="docs/images/topology.jpg" alt="The Topology map: visitors on the left, sites in the middle, services on the right, live traffic on every cable" width="900">

</div>

Ayana sits in front of your services. It terminates HTTPS, filters attacks with the OWASP Core
Rule Set, cleans up error responses before visitors see them, and routes every site to the right
service. You draw those routes on a live map: canary splits, header matches, shadow copies,
faults, fixed responses and local tunnels. Route changes swap in memory, with no reloads and no
dropped requests.

## Where it sits

Ayana needs nothing in front of it. Put it on the internet whichever way suits you:

```mermaid
flowchart LR
    V([Visitors])
    V -->|HTTPS| X[Ayana<br/>own HTTPS: Let's Encrypt,<br/>ZeroSSL, local CA, HTTP/3]
    V -->|HTTPS| P[Traefik · cloudflared ·<br/>nginx · a load balancer] -->|HTTP| Y[Ayana]
    V -->|HTTP| Z[Ayana<br/>plain HTTP:<br/>a LAN, a lab]
    X & Y & Z --> S[(your services)]
```

| | When | Start it with |
| :--- | :--- | :--- |
| **On its own, with HTTPS** | A server with ports 80 and 443 for Ayana | `-https :443 -acme-email you@example.com` |
| **Behind a proxy** | Dokploy's Traefik, a Cloudflare tunnel, nginx, a cloud load balancer | nothing extra; list the proxy in `-trusted-proxies` |
| **Plain HTTP** | Inside a network, development, a lab | nothing extra |

## How a request travels

```mermaid
flowchart LR
    V([Visitors]) --> T[HTTPS by Ayana<br/>or by a proxy in front<br/>or plain HTTP]
    T --> K[Checks<br/>rate limit · countries<br/>firewall · login · cache]
    K --> R{{In-memory router}}
    R -->|80%| S1[abc-1]
    R -->|20%| S2[abc-2]
    R -.->|if X-Dev-Route is budi| LT[Local tunnel<br/>tun_budi]
    R -.->|shadow copy| SH[abc-next]
    R --> F[Fixed response · redirect · fault]
    S1 & S2 & LT & F --> E[Error cleaner<br/>mask · allowlist · rewrite]
    E --> V2([Visitors])
```

Every step is optional and set per site. Draining, retries and circuit breakers come with every
service; a request that comes round to the same edge twice is stopped with `508 Loop Detected`.

## A look around

<table>
  <tr>
    <td width="50%"><img src="docs/images/overview.jpg" alt="Edge overview"><br/><b>Overview.</b> Traffic, latency and errors across every site, live.</td>
    <td width="50%"><img src="docs/images/site.jpg" alt="A site's overview"><br/><b>A site.</b> How a visit travels, and every check it passes, in order.</td>
  </tr>
  <tr>
    <td><img src="docs/images/requests.jpg" alt="Live requests"><br/><b>Requests.</b> Every request as it happens; open one to see the raw and cleaned answer, replay it or copy it as cURL.</td>
    <td><img src="docs/images/history.jpg" alt="A change in History"><br/><b>History.</b> Every change is a version, shown as a diff; roll back in one click.</td>
  </tr>
  <tr>
    <td><img src="docs/images/topology-popup.jpg" alt="Editing a site on the map"><br/><b>Edit on the map.</b> Click a site for its numbers, steps and checks; right-click to add steps, sites or tunnels.</td>
    <td><img src="docs/images/setup.jpg" alt="First run"><br/><b>First run.</b> The only required step: create the first account.</td>
  </tr>
</table>

## What it does

| | |
| :--- | :--- |
| **Routing** | Sites on a domain, `*.wildcard`, an IP or `host:port`, reached directly, through cloudflared, or only on your network. Weighted splits for canary and blue-green, header and cookie matches, async shadow copies, fixed responses, redirects and fault injection. Every change swaps the routing table atomically. |
| **Resilience** | Connection draining, passive retry of 502/503/504 on another branch, circuit breakers with half-open probes, active health checks, and loop detection. |
| **HTTPS** | Embedded [Caddy](https://caddyserver.com): automatic Let's Encrypt and ZeroSSL, a local CA for IPs and LAN names, wildcard certificates over Cloudflare DNS, your own PEM files, HTTP/2 and HTTP/3. |
| **Firewall** | [Coraza](https://coraza.io) with the [OWASP CRS](https://coreruleset.org) per site, in Watch or Block mode, with paranoia levels and "allow for this endpoint only" exceptions. Each match shows the payload with the matching part highlighted. |
| **Access** | Rate limits per IP, API key or header; a filter by country and network (ASN); a login wall per site with passwords (bcrypt), API keys, or JWTs checked against the issuer's JWKS. |
| **Error cleaner** | Rewrites, masks or allowlists response bodies on the statuses you choose, and hides card numbers, tokens and personal data. The original stays on the edge under its ray ID. |
| **Cache** | An edge cache for GET with request coalescing: many identical requests, one call to the service. |
| **Behind proxies** | Behind cloudflared, Traefik or a load balancer, Ayana reads the real visitor IP, scheme and host, but only from proxies you trust. |
| **Local tunnels** | `ayana link` connects an app on any machine; a site can send all its traffic there, only tagged requests, or a shadow copy. |
| **Accounts** | Sign in with a username or email; see where you're signed in; personal API tokens. |

The folder layout is in [`docs/STRUCTURE.md`](docs/STRUCTURE.md).

## Install on Linux

```bash
curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh
```

On a 64-bit server (amd64 or arm64) with systemd, this builds Ayana from source and runs the
engine and the dashboard as services under their own `ayana` user, with the data in
`/var/lib/ayana`. At the end it prints the dashboard's address: open it and create the first
account. Options go after `sh -s --`:

```bash
# HTTPS with automatic certificates (ports 80 and 443 must reach this server)
curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh -s -- --acme-email you@example.com
# On Docker instead, with docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/YCR17/Ayana/main/install.sh | sh -s -- --mode docker
```

Run it again to update; it keeps your settings. `--uninstall` removes Ayana and keeps the data,
and `--help` lists every option (branch, folders, ports, the dashboard, and more).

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

The first time you open the dashboard it asks you to create an account. After that, every API
call needs a signed-in user or a personal API token.

Try the demo sites:

```bash
curl -H "Host: app.localhost" http://127.0.0.1:8080/api/products
curl -H "Host: app.localhost" -H "X-Dev-Route: budi" http://127.0.0.1:8080/
```

Leave `NEXT_PUBLIC_API_URL` empty in `.env.local` to run the dashboard on built-in sample data,
with no engine at all.

## Running on Docker

```bash
cp .env.example .env                   # every setting, with what it does
docker network create dokploy-network  # once; Dokploy already has it
docker compose up -d --build
```

```mermaid
flowchart LR
    U([Visitors and you]) -->|HTTPS| P[Traefik · cloudflared<br/>or another proxy]
    U -.->|or straight in: HTTPS by Ayana,<br/>or plain HTTP, once ports are published| A
    subgraph net [dokploy-network]
      P -->|HTTP: your sites| A[ayana:80<br/>engine]
      P -->|HTTP: the dashboard's domain| D[ayana-dashboard:3000<br/>dashboard]
      D -->|/edge-api to port 9090| A
      A --> S[(your services<br/>by container name)]
    end
```

Two containers, `ayana` (the engine) and `dashboard`, on the existing `dokploy-network`. The
compose file is set up for the common case on a Dokploy server, a proxy in front, so nothing is
published on the host: Dokploy's Traefik or cloudflared reach the containers by name. Ayana can
just as well take visitors itself (see the end of this section). The database, certificates and
the local CA live in the `ayana-data` volume.

| Inside dokploy-network | What | Give it a domain like |
| :--- | :--- | :--- |
| `ayana:80` | Visitors, for every site you add | `shop.example.com`, … |
| `ayana-dashboard:3000` | The dashboard | `ayana.example.com` |

The API (`ayana:9090`) needs no domain: browsers call `/edge-api` on the dashboard, and the
dashboard passes those calls, live updates included, to the engine. So only the dashboard faces
the internet, and there is no CORS to set up. Then set in `.env`:

- `AYANA_TRUSTED_PROXIES`: the subnet of `dokploy-network` (`docker network inspect
  dokploy-network`), so real visitor IPs from Traefik, Cloudflare and the dashboard are believed.
- `AYANA_PUBLIC_IP`: the server's public address, for the DNS records the dashboard shows.

Open the dashboard and create the first account; if it can't reach the engine, the sign-in page
says so and why. `AYANA_HTTPS` stays empty, because the proxy in front does HTTPS.

Other containers reach Ayana as `ayana` and the dashboard as `ayana-dashboard` (`AYANA_ALIAS`,
`DASHBOARD_ALIAS`).

**No proxy in front?** Uncomment the `ports` blocks in `docker-compose.yml` so the host's ports
80 and 443 lead to Ayana, then either set `AYANA_HTTPS=:443` and `AYANA_ACME_EMAIL` for HTTPS with
automatic certificates, or leave `AYANA_HTTPS` empty for plain HTTP. To reach services on the
Docker host itself, uncomment `extra_hosts` and use `http://host.docker.internal:PORT`.

## Running it on a server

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
| `-origins` | `http://localhost:3000,http://127.0.0.1:3000` | Dashboard origins allowed to call the API directly |
| `-trusted-proxies` | `127.0.0.0/8,::1` | Proxies whose `X-Forwarded-*` and `CF-*` headers are believed |
| `-geoip-country` | empty | A [DB-IP Lite](https://db-ip.com/db/lite.php) country CSV (`.csv` or `.csv.gz`) for the country filter |
| `-geoip-asn` | empty | A DB-IP Lite ASN CSV for blocking networks such as data centres |
| `-public-ip` | this machine's public addresses | Addresses visitors reach this edge on, for DNS records and the DNS check |
| `-demo` | `false` | Two sample backends and sample sites in an empty database |
| `-demo-traffic` | `false` | With `-demo`: a steady stream of made-up requests to the sample sites |

Every flag can also be set as an environment variable: `AYANA_` and the flag name in capitals,
`-` as `_` (`-acme-email` is `AYANA_ACME_EMAIL`). A flag on the command line wins.
`AYANA_TOKEN` sets a master key for the API (`Authorization: Bearer …`), for automation; people
sign in instead.

**Behind cloudflared.** Point the tunnel at Ayana's HTTP port and leave `httpHostHeader` unset, so
the public name reaches Ayana:

```yaml
ingress:
  - hostname: shop.example.com
    service: http://localhost:8080   # http://ayana:80 on Docker
  - service: http_status:404
```

Visitors' real IPs come from `CF-Connecting-IP` and their country from `CF-IPCountry`, so the
country filter works without a GeoIP file.

**Testing HTTPS locally:**

```bash
./bin/ayana -demo -https 127.0.0.1:8443
curl --cacert bin/ayana-data/pki/authorities/local/root.crt \
     --resolve app.localhost:8443:127.0.0.1 https://app.localhost:8443/
```

## Local tunnels

```mermaid
sequenceDiagram
    participant App as Your app on port 3000
    participant CLI as ayana link
    participant Edge as Ayana edge
    participant V as Visitor
    CLI->>Edge: WebSocket to /.well-known/ayana/tunnel (token)
    Note over CLI,Edge: one connection, pings every 30 s
    V->>Edge: GET shop.example.com/cart
    Edge->>CLI: the request
    CLI->>App: GET /cart
    App-->>CLI: 200
    CLI-->>Edge: the answer
    Edge-->>V: 200
```

1. Create a personal API token in the dashboard, under **Profile → Personal API tokens**.
2. Where your app runs:

   ```bash
   ayana link -edge https://ayana-proxy.example.com -token ayt_… -tunnel tun_dev -port 3000
   ```

3. In Topology, right-click a site → **Send to a tunnel** → `tun_dev`, and save. The whole site
   now answers from your app; or put a header match in front so only requests tagged
   `X-Dev-Route: …` go there, or a shadow copy so your app sees real traffic while visitors keep
   the normal answer.

The tunnel carries HTTP (bodies up to 10 MB, 30 s per request), reconnects by itself, and works
from behind NAT, because your machine makes the connection.

## API

The dashboard uses the same REST and WebSocket API you can script against. It is described in
[`api/openapi.yaml`](api/openapi.yaml).

```bash
curl -H "Authorization: Bearer ayt_…" http://127.0.0.1:9090/v1/domains
```

## Development

```bash
pnpm test                                     # go vet, every Go test, and the dashboard's map logic
pnpm test:dashboard                           # tests/dashboard: wiring, conditions, switching steps off, the rewrite warning
pnpm --filter dashboard lint                  # dashboard lint
cd apps/dashboard && npx tsc --noEmit         # dashboard types
```

Tests live in `tests/`: `tests/e2e` (the engine from the outside, with real traffic) and
`tests/dashboard` (the map's logic). Unit tests that need a package's insides stay beside it, as
Go requires.

**End-to-end, with real traffic.** Every route step is tested the way it runs in production:
routes are saved through the same API the dashboard uses, requests go through the proxy port to
real HTTP services, and each request is checked on three sides: what the visitor got, what the
service received (path, query, headers, body), and what the edge recorded about it.

```bash
pnpm test:e2e        # go test ./tests/e2e/: the whole engine in process, ~20 s (skipped with -short)
pnpm test:traffic    # builds bin/ayana, starts a throwaway edge and runs tests/e2e/traffic.mjs, ~45 s
```

They cover every match (path, header or cookie, method, query, visitor address, country, time of
day), path rewrite, headers, body rewrite (text and regex, gzip, redirects and cookies), failover (a service killed mid-traffic and brought back, bodies kept),
load balance (in turn, least busy, sticky, random, a service dying), retry (bodies, POST never
repeated, time limit), a match and a shadow copy further along a route, a condition's rules
(each with its own cable), the rate limit, login (people, API keys), cache (paths, merged
requests), firewall, countries, clean errors, maintenance page and waiting room, steps in front
of every route, and every kind of step switched off (passing traffic on, or stopping it). Plus:
1500 requests while the route is changed 15 times (none may fail), the per-cable numbers the
map shows, and the values the API must refuse.

## Status

Working today: everything above. Settings show what the running edge uses; the start-up options
change it. Not built yet: cluster mode (PostgreSQL, Redis and ClickHouse), Docker service
discovery (its screens exist but are hidden), alert delivery, and preview URLs.

## Contributing

Ayana is open to contributions, and anyone is welcome to join in. Found a bug, have an idea, or
want to fix something that annoys you? Open an [issue](https://github.com/YCR17/Ayana/issues) to
talk it through, or send a pull request straight away. Small fixes, docs, tests and new ideas
are all appreciated. [Development](#development) shows how to run the tests; please run them
before you open a pull request.

## License

Ayana is licensed under the [Apache License 2.0](LICENSE). See [`NOTICE`](NOTICE).

It builds on many open-source projects; they and their licenses are credited in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
