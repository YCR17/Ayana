# Folder structure

A monorepo with one Go module (the engine and the CLI) and one pnpm workspace (the dashboard).

```text
Ayana/
├── cmd/
│   ├── ayana/                 The single binary: data plane + control plane (flags in main.go)
│   └── ayana-cli/             Developer CLI: `ayana-cli link -tunnel tun_budi -port 3000` (also `ayana link`)
│
├── internal/
│   ├── dataplane/             Everything a visitor's request passes through
│   │   ├── ingress/           Embedded Caddy: TLS, ACME, local CA, HTTP/3
│   │   ├── edgeguard/         Trusted proxies (real IP, scheme, host), rate limiter
│   │   ├── geoip/             Country and network lookup (DB-IP Lite CSV) and the filter
│   │   ├── waf/               Coraza + OWASP CRS, compiled once per setting
│   │   ├── auth/              Site login wall: Basic (bcrypt), API keys, JWT via JWKS
│   │   ├── cache/             GET cache with request coalescing
│   │   ├── router/            In-memory routing table (atomic swap), splits, matches,
│   │   │                      mirrors, mocks, redirects, faults, retry
│   │   ├── upstream/          Target pool: health checks, circuit breakers, draining
│   │   └── sanitizer/         Error cleaner: conditional buffering, JSON rewrite, masking
│   ├── controlplane/
│   │   ├── api/               REST + WebSocket API for the dashboard, sign-in, users, replay
│   │   └── validate/          Checks a site or service before it is stored
│   ├── webui/                 The built dashboard (dist/), carried inside the binary with go:embed
│   ├── store/                 SQLite (WAL): sites, services, history, edge timeline, users
│   │   └── migrations/        Numbered SQL migrations
│   ├── telemetry/             Ring buffer of requests, per-site and per-cable stats, WAF events
│   ├── tunnel/                Local tunnel hub (server) and client used by ayana-cli
│   └── demo/                  Sample backends and seed data for -demo; traffic for -demo-traffic
│
├── pkg/config/                The configuration types, shared by every package
│
├── apps/dashboard/            Vite + React Router + React Flow control plane UI (pnpm build
│                              writes it to internal/webui/dist)
│   └── src/
│       ├── routes.tsx         Every URL and the page it opens
│       ├── pages/             Pages: overview, topology, sites, site (one site's tabs), services,
│       │                      tunnels, settings/*, profile, login
│       ├── components/
│       │   ├── edge-topology/ The Topology map: model, nodes, popups, timeline
│       │   ├── topology/      Check forms and the per-site route editor
│       │   ├── sites/         Site overview, the "how traffic reaches Ayana" picker
│       │   ├── services/      Service form fields
│       │   ├── profile/       Profile parts: details, password, sessions, tokens
│       │   ├── settings/      Settings card and navigation
│       │   ├── shell/         Sidebar, top bar, command menu, account menu
│       │   ├── charts/        Lightweight SVG charts
│       │   └── ui/            Drawer, form bits, switches
│       └── lib/               API client, session, edge data, adapters, types, sample data
│
├── api/openapi.yaml           The API, endpoint by endpoint
├── configs/                   An example site configuration
├── deploy/docker/             The Dockerfile: builds the dashboard, then the engine with it inside
├── docker-compose.yml         Ayana on Docker; settings in .env (.env.example lists them)
├── install.sh                 Linux installer: install, update (--check), remove
├── .github/workflows/         release.yml: builds and publishes a release when a tag is pushed
└── docs/                      This file
```
