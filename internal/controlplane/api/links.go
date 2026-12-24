package api

import (
	"net/http"
	"net/url"
	"strings"
	"time"

	"ayana/pkg/config"
)

// signLink makes a link a signed-links step will let through, so nobody has to write code to
// hand out a download. POST /v1/domains/{id}/steps/{node}/link {"path":"/files/a.zip","minutes":60}
func (s *Server) signLink(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var in struct {
		Path    string `json:"path"`
		Minutes int    `json:"minutes"`
	}
	if !decode(w, r, &in) {
		return
	}
	if !strings.HasPrefix(in.Path, "/") || strings.ContainsAny(in.Path, "?#") {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Give a path like /files/report.pdf"})
		return
	}
	if in.Minutes < 1 || in.Minutes > 30*24*60 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "A link lasts from 1 minute to 30 days"})
		return
	}
	secret := ""
	config.EachNode(d.Routes.Nodes, func(n *config.Node) {
		if n.ID == r.PathValue("node") && n.Kind == config.NodeSigned {
			secret = n.Secret
		}
	})
	if secret == "" {
		reply(w, http.StatusConflict, apiError{Error: "Save the step first: it has no key yet"})
		return
	}
	link := (&url.URL{Path: in.Path}).EscapedPath() + "?" + config.SignedQuery(secret, in.Path, time.Duration(in.Minutes)*time.Minute)
	// A site with one address gets the whole link; the others only the part after the host.
	if host := d.Host; host != config.AnyHost && !strings.HasPrefix(host, "*.") {
		scheme := "http://"
		if d.HTTPS() {
			scheme = "https://"
		}
		link = scheme + host + link
	}
	reply(w, http.StatusOK, map[string]string{"url": link})
}
