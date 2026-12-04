// Package ingress embeds Caddy in front of the router when Ayana serves HTTPS itself
// (-https): TLS termination by SNI, automatic certificates (Let's Encrypt / ZeroSSL over
// HTTP-01 or TLS-ALPN, Cloudflare DNS-01 for wildcards, Ayana's local CA for IPs and LAN
// names), uploaded certificates, HTTP/2 and HTTP/3. Every request then goes through the
// router's own pipeline (limit, geo, WAF, login, routes, error cleaner).
//
// Only certificate settings reach Caddy, so route changes never reload TLS.
package ingress
