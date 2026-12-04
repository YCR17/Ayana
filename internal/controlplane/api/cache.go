package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"

	"ayana/internal/store"
)

/* ---------------- edge cache ---------------- */

// cacheStats is one site's cache: how much it holds and how often it answered.
func (s *Server) cacheStats(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.Store.GetDomain(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, s.Router.Cache(id))
}

// purgeCache drops a site's cached answers whose path starts with prefix ("" = all of them).
func (s *Server) purgeCache(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Prefix string `json:"prefix"`
	}
	if r.ContentLength != 0 && !decode(w, r, &b) {
		return
	}
	id := r.PathValue("id")
	if _, err := s.Store.GetDomain(r.Context(), id); err != nil {
		s.fail(w, err)
		return
	}
	prefix := strings.TrimSpace(b.Prefix)
	if prefix != "" && !strings.HasPrefix(prefix, "/") {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "A path starts with /, like /api/products"})
		return
	}
	n := s.Router.PurgeCache(id, prefix)
	s.Log.Info("cache purged", "site", id, "prefix", prefix, "entries", n)
	reply(w, 200, map[string]int{"purged": n})
}

/* ---------------- dashboard layout ---------------- */

// Small per-edge state the dashboard keeps for itself, like where items sit on the
// Topology map. Not configuration: no versions, no timeline.

var uiKeyRe = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)

const maxUIBody = 512 << 10

func uiKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	k := r.PathValue("key")
	if !uiKeyRe.MatchString(k) {
		reply(w, http.StatusBadRequest, apiError{Error: "Keys are 1 to 64 lowercase letters, digits or dashes"})
		return "", false
	}
	return k, true
}

func (s *Server) getUI(w http.ResponseWriter, r *http.Request) {
	k, ok := uiKey(w, r)
	if !ok {
		return
	}
	body, err := s.Store.GetUI(r.Context(), k)
	if errors.Is(err, store.ErrNotFound) {
		reply(w, http.StatusNotFound, apiError{Error: "Nothing stored for " + k + " yet"})
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, body)
}

func (s *Server) putUI(w http.ResponseWriter, r *http.Request) {
	k, ok := uiKey(w, r)
	if !ok {
		return
	}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxUIBody))
	if err != nil {
		reply(w, http.StatusRequestEntityTooLarge, apiError{Error: "Keep it under 512 KB"})
		return
	}
	if !json.Valid(b) {
		reply(w, http.StatusBadRequest, apiError{Error: "The body must be JSON"})
		return
	}
	if err := s.Store.PutUI(r.Context(), k, string(b)); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
