# Ayana dashboard

The control plane UI for [Ayana](../../README.md): a Vite single-page app on React 19 and
React Router, with React Flow for the Topology map, Zustand and Tailwind CSS 4. It builds to
plain files (`dist/`), so the engine can serve it.

```bash
cp .env.example .env.local   # point VITE_API_URL at the engine's -admin address
pnpm dev                     # http://localhost:3000
pnpm build                   # type-checks, then writes dist/
```

Leave `VITE_API_URL` empty to run on built-in sample data without an engine; any
username and password then signs you in.

| Where | What |
| :--- | :--- |
| `src/routes.tsx` | Every URL and the page it opens (pages download when first opened) |
| `src/pages/` | Pages: overview, topology, sites, site (one site's tabs), services, tunnels, settings, profile, login |
| `src/components/edge-topology/` | The Topology map: model, nodes, popups, timeline |
| `src/components/topology/` | The check forms (HTTPS, limit, countries, firewall, login, cache, clean errors) |
| `src/lib/` | API client, session, edge data, types that mirror the engine's `pkg/config`, `nav.tsx` (links and navigation) |
| `public/` | Favicon and logo |
