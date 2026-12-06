package api

import (
	"net"
	"net/http"
	"strings"
)

/* ---------------- who a ban step keeps off ---------------- */

// bans lists the visitors banned now on one site, the last to be let off first.
func (s *Server) bans(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.Store.GetDomain(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, s.Router.Bans(id))
}

// unban lets one visitor off a ban step's list: DELETE …/bans/{node}?ip=203.0.113.9
func (s *Server) unban(w http.ResponseWriter, r *http.Request) {
	id, node := r.PathValue("id"), r.PathValue("node")
	if _, err := s.Store.GetDomain(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	ip := strings.TrimSpace(r.URL.Query().Get("ip"))
	if net.ParseIP(ip) == nil {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Say which address to let off, like ?ip=203.0.113.9"})
		return
	}
	if !s.Router.Unban(id, node, ip) {
		reply(w, http.StatusNotFound, apiError{Error: "That address is not banned there"})
		return
	}
	s.Log.Info("unbanned", "site", id, "step", node, "ip", ip)
	w.WriteHeader(http.StatusNoContent)
}
