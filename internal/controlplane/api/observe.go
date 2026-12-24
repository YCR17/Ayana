package api

import (
	"net/http"
	"time"

	"ayana/internal/dataplane/router"
	"ayana/pkg/config"
)

// stepOf is one step of a saved site; it answers 404 itself when there is none of that kind.
func (s *Server) stepOf(w http.ResponseWriter, r *http.Request, kind config.NodeKind) (step config.Node, ok bool) {
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return step, false
	}
	config.EachNode(d.Routes.Nodes, func(n *config.Node) {
		if n.ID == r.PathValue("node") && n.Kind == kind {
			step, ok = *n, true
		}
	})
	if !ok {
		reply(w, http.StatusNotFound, apiError{Error: "Save the step first"})
	}
	return step, ok
}

func (s *Server) tapped(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.stepOf(w, r, config.NodeTap); !ok {
		return
	}
	until, entries := s.Router.Tapped(r.PathValue("id"), r.PathValue("node"))
	out := struct {
		Until   *time.Time        `json:"until,omitempty"`
		Entries []router.TapEntry `json:"entries"`
	}{Entries: entries}
	if !until.IsZero() {
		out.Until = &until
	}
	reply(w, http.StatusOK, out)
}

// startTap records what passes the step for a while: POST …/tap {"minutes":5}
func (s *Server) startTap(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.stepOf(w, r, config.NodeTap); !ok {
		return
	}
	var in struct {
		Minutes int `json:"minutes"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Minutes < 1 || in.Minutes > 30 {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Record from 1 to 30 minutes"})
		return
	}
	id, node := r.PathValue("id"), r.PathValue("node")
	until := s.Router.StartTap(id, node, time.Duration(in.Minutes)*time.Minute)
	s.Log.Info("recording requests", "site", id, "step", node, "minutes", in.Minutes)
	reply(w, http.StatusOK, map[string]time.Time{"until": until})
}

func (s *Server) stopTap(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.stepOf(w, r, config.NodeTap); !ok {
		return
	}
	s.Router.StopTap(r.PathValue("id"), r.PathValue("node"))
	w.WriteHeader(http.StatusNoContent)
}

// testAlert sends one message with the step's saved settings.
func (s *Server) testAlert(w http.ResponseWriter, r *http.Request) {
	n, ok := s.stepOf(w, r, config.NodeAlert)
	if !ok {
		return
	}
	if err := router.SendAlert(r.Context(), n, "Ayana: a test from this alert step"); err != nil {
		reply(w, http.StatusBadGateway, apiError{Error: "Not sent: " + err.Error()})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
