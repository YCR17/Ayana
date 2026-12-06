# Third-party software and credits

Ayana stands on the work of many open-source projects. Thank you to everyone who builds and
maintains them. Each keeps its own license; the full texts ship with the packages (in the Go
module cache and in `node_modules`) and are linked below.

Versions are the ones pinned in `go.mod` and `apps/dashboard/package.json` at the time of
writing. Their own dependencies (for example Caddy's) are under their own licenses too:
run `go list -m all` and `pnpm licenses list` for the complete, current list.

## Engine (Go)

| Project | Version | License | Used for |
| :--- | :--- | :--- | :--- |
| [Caddy](https://github.com/caddyserver/caddy) | v2.11.9 | Apache-2.0 | Embedded HTTPS: TLS termination, HTTP/2, HTTP/3 |
| [CertMagic](https://github.com/caddyserver/certmagic) | v0.25.6 | Apache-2.0 | Automatic certificates (ACME: Let's Encrypt, ZeroSSL) |
| [caddy-dns/cloudflare](https://github.com/caddy-dns/cloudflare) | v0.2.4 | Apache-2.0 | DNS-01 challenges for wildcard certificates |
| [Coraza WAF](https://github.com/corazawaf/coraza) | v3.8.1 | Apache-2.0 | The web application firewall engine |
| [Coraza Core Rule Set](https://github.com/corazawaf/coraza-coreruleset) | v4.25.0 | Apache-2.0 | Embeds the OWASP CRS for Coraza |
| [OWASP Core Rule Set](https://github.com/coreruleset/coreruleset) | 4.x (bundled) | Apache-2.0 | The firewall rules: SQLi, XSS, RCE, LFI and more |
| [coder/websocket](https://github.com/coder/websocket) | v1.8.15 | ISC | Live dashboard stream and the local tunnel |
| [gjson](https://github.com/tidwall/gjson) | v1.21.0 | MIT | Reading JSON error bodies in the response sanitizer |
| [sjson](https://github.com/tidwall/sjson) | v1.2.11 | MIT | Rewriting JSON error bodies in the response sanitizer |
| [brotli](https://github.com/andybalholm/brotli) | v1.3.0 | MIT | Decompressing brotli responses before sanitizing |
| [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | v1.64.0 | BSD-3-Clause | SQLite in pure Go (no cgo) for config, history and users |
| [SQLite](https://sqlite.org) | (via modernc) | Public domain | The database itself |
| [golang.org/x/crypto](https://pkg.go.dev/golang.org/x/crypto) | v0.59.0 | BSD-3-Clause | bcrypt for passwords |
| [Go](https://go.dev) standard library | 1.26 | BSD-3-Clause | Everything else, including JWT signature checks |

## Dashboard (TypeScript)

| Project | Version | License | Used for |
| :--- | :--- | :--- | :--- |
| [Vite](https://github.com/vitejs/vite) | 7.x | MIT | Building and serving the dashboard |
| [React](https://github.com/facebook/react) and React DOM | 19.3.1 | MIT | UI |
| [React Router](https://github.com/remix-run/react-router) (`react-router-dom`) | 7.x | MIT | Pages and links |
| [React Flow](https://github.com/xyflow/xyflow) (`@xyflow/react`) | 12.x | MIT | The Topology map |
| [Zustand](https://github.com/pmndrs/zustand) | 5.x | MIT | State |
| [Lucide](https://github.com/lucide-icons/lucide) (`lucide-react`) | latest | ISC | Icons |
| [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) | 4.3.3 | MIT | Styling |
| [TypeScript](https://github.com/microsoft/TypeScript) | 5.x | Apache-2.0 | Development only |
| [ESLint](https://github.com/eslint/eslint), `typescript-eslint` and `eslint-plugin-react-hooks` | 10.x / latest | MIT | Development only |

## Fonts

Packaged with Fontsource (`@fontsource-variable/mona-sans`, `@fontsource-variable/martian-mono`) and served with the dashboard.

| Font | License | By |
| :--- | :--- | :--- |
| [Mona Sans](https://github.com/github/mona-sans) | SIL Open Font License 1.1 | GitHub |
| [Martian Mono](https://github.com/evilmartians/mono) | SIL Open Font License 1.1 | Evil Martians |

## Data you can add

Not included in this repository; downloaded by the person running Ayana.

| Data | License | Used for |
| :--- | :--- | :--- |
| [DB-IP Lite](https://db-ip.com/db/lite.php) country and ASN CSV | CC BY 4.0 | The country and network filter (`-geoip-country`, `-geoip-asn`). CC BY 4.0 asks you to credit DB-IP.com wherever you show data from it. |

## Ideas and inspiration

Ayana's request lifecycle follows the [OWASP CRS](https://coreruleset.org) anomaly-scoring
model and Caddy's approach to automatic HTTPS. No code from Cloudflare, ngrok, Nginx Proxy
Manager or Traefik is included; they are named in the docs only for comparison.
