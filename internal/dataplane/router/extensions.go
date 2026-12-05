package router

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"

	"ayana/internal/dataplane/geoip"
	"ayana/internal/tunnel"
)

/*
  Two parts of the pipeline that live outside the routing table: the country and network
  filter (GeoIP) and developers' local tunnels (ayana-cli link). Both are optional: without a
  GeoIP file the filter uses the country a trusted proxy (Cloudflare) sends, and without a hub
  a local tunnel step answers 502 tunnel_not_connected.
*/

type extensions struct {
	geo     atomic.Pointer[geoip.DB]
	tunnels atomic.Pointer[tunnel.Hub]
}

// SetGeo gives the router a country and network database (nil to drop it).
func (rt *Router) SetGeo(db *geoip.DB) { rt.ext.geo.Store(db) }

// SetTunnels gives the router the hub developers' machines connect to.
func (rt *Router) SetTunnels(h *tunnel.Hub) { rt.ext.tunnels.Store(h) }

// serveTunnelConnect answers ayana-cli's connection, wherever it arrives on the visitor port.
func (rt *Router) serveTunnelConnect(w http.ResponseWriter, r *http.Request) bool {
	h := rt.ext.tunnels.Load()
	if h == nil || r.URL.Path != tunnel.ConnectPath {
		return false
	}
	h.ServeHTTP(w, r)
	return true
}

// locate fills in the visitor's country (when no trusted proxy told us) and network from the
// database, for matches on country and the countries step.
func (rt *Router) locate(x *exchange) {
	if db := rt.ext.geo.Load(); db != nil {
		country, asn := db.Lookup(x.rec.ClientIP)
		if x.rec.Country == "" {
			x.rec.Country = country
		}
		x.asn = asn
	}
}

// geoBlocked applies a countries step: its always-allowed addresses pass, the rest by country
// and network.
func (rt *Router) geoBlocked(x *exchange, n *node) bool {
	if n.cfg.Geo == nil || n.ips.Contains(x.rec.ClientIP) {
		return false
	}
	g := *n.cfg.Geo
	g.Enabled = true // the step is the switch
	block, _ := geoip.Decide(g, x.rec.Country, x.asn)
	if !block {
		return false
	}
	x.rec.Blocked = "geo_ip"
	writeJSON(x.w, http.StatusForbidden, map[string]string{"error": "blocked_region", "ray_id": x.rec.RayID})
	return true
}

// mirrorToTunnel sends a copy of the request to a developer's machine and throws the answer
// away: the visitor gets the everyday answer, the app behind the tunnel sees real traffic.
// Nothing happens while the tunnel is not connected.
func (rt *Router) mirrorToTunnel(x *exchange, tunnelID string) {
	h := rt.ext.tunnels.Load()
	if h == nil || !h.Connected(tunnelID) {
		return
	}
	body := x.body
	if body == nil {
		body = []byte{} // never read the visitor's body here; the everyday route still needs it
	}
	ctx, cancel := context.WithTimeout(context.Background(), tunnel.RequestTimeout)
	req := x.r.Clone(ctx)
	req.Body = http.NoBody
	req.Header.Set("Ayana-Mirror", "1")
	rt.markHop(req.Header, x.hops)
	go func() {
		defer cancel()
		_ = h.Forward(discard{h: http.Header{}}, req, tunnelID, body)
	}()
}

// discard is a response nobody reads: where a shadow copy's answer goes.
type discard struct{ h http.Header }

func (d discard) Header() http.Header         { return d.h }
func (d discard) Write(b []byte) (int, error) { return len(b), nil }
func (d discard) WriteHeader(int)             {}

// toTunnel sends the request to the developer's machine holding the step's tunnel. With
// retryable, a tunnel that is not connected fails quietly so a failover can move on.
func (rt *Router) toTunnel(x *exchange, tunnelID string, retryable bool) (failed bool) {
	h := rt.ext.tunnels.Load()
	if h == nil || retryable && !h.Connected(tunnelID) {
		if !retryable {
			rt.fail(x, http.StatusBadGateway, "tunnel_not_connected")
		}
		return true
	}
	x.rec.Upstream = "tunnel " + tunnelID
	rt.markHop(x.r.Header, x.hops) // the app behind the tunnel could point back here too
	if err := h.Forward(x.w, x.r, tunnelID, x.body); err != nil {
		if errors.Is(err, tunnel.ErrNotConnected) {
			rt.fail(x, http.StatusBadGateway, "tunnel_not_connected")
		} else {
			rt.fail(x, http.StatusBadGateway, "tunnel_error")
		}
		return true
	}
	return false
}
