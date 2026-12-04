package main

import (
	"crypto/subtle"
	"log/slog"
	"net/http"
	"os"
	"strings"

	"ayana/internal/controlplane/api"
	"ayana/internal/dataplane/geoip"
	"ayana/internal/dataplane/router"
	"ayana/internal/store"
	"ayana/internal/tunnel"
)

// setupExtensions loads the country and network data (when given) and opens the hub that
// `ayana-cli link` connects to. A developer proves who they are with a personal API token
// from the dashboard, or the AYANA_TOKEN master key.
func setupExtensions(log *slog.Logger, st *store.Store, rt *router.Router, srv *api.Server, countryCSV, asnCSV string) error {
	if countryCSV != "" || asnCSV != "" {
		db, err := geoip.Load(countryCSV, asnCSV)
		if err != nil {
			return err
		}
		c, a := db.Ranges()
		rt.SetGeo(db)
		log.Info("country and network data loaded", "country_ranges", c, "network_ranges", a)
	}

	master := os.Getenv("AYANA_TOKEN")
	hub := tunnel.NewHub(func(r *http.Request, token string) (string, bool) {
		if master != "" && subtle.ConstantTimeCompare([]byte(token), []byte(master)) == 1 {
			return "master key", true
		}
		if !strings.HasPrefix(token, "ayt_") && !strings.HasPrefix(token, "ays_") {
			return "", false
		}
		u, _, _, err := st.UserBySecret(r.Context(), token)
		if err != nil {
			return "", false
		}
		return u.Username, true
	}, log)
	rt.SetTunnels(hub)
	srv.Tunnels = hub
	return nil
}
