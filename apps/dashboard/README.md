# Ayana dashboard

The control plane UI for [Ayana](../../README.md): Next.js 16 (App Router), React 19,
React Flow for the Topology map, Zustand and Tailwind CSS 4.

```bash
cp .env.example .env.local   # point NEXT_PUBLIC_API_URL at the engine's -admin address
pnpm dev                     # http://localhost:3000
```

Leave `NEXT_PUBLIC_API_URL` empty to run on built-in sample data without an engine; any
username and password then signs you in.

| Where | What |
| :--- | :--- |
| `src/app/` | Pages: overview, topology, sites, services, tunnels, settings, profile, login |
| `src/components/edge-topology/` | The Topology map: model, nodes, popups, timeline |
| `src/components/topology/` | The check forms (HTTPS, limit, countries, firewall, login, cache, clean errors) |
| `src/lib/` | API client, session, edge data, types that mirror the engine's `pkg/config` |

The engine's API is described in [`api/openapi.yaml`](../../api/openapi.yaml).
