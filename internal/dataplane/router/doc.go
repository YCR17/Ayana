// Package router is pipeline slot 5: the lock-free in-memory routing table
// (atomic.Value / atomic.Pointer). It resolves dev overrides (X-Dev-Route),
// weighted / active upstreams, shadow mirrors and mock / chaos nodes. Route
// changes are a pointer swap and never reload Caddy or the WAF rules.
package router
