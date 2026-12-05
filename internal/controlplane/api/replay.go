package api

import (
	"context"
	"crypto/tls"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"ayana/internal/tunnel"
)

// insecureTransport is for services marked "skip TLS verify" (self-signed backends).
func insecureTransport() http.RoundTripper {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} //nolint:gosec // opt-in per service
	return t
}

// tunnels lists the developers' machines linked right now (ayana-cli link).
func (s *Server) tunnels(w http.ResponseWriter, r *http.Request) {
	list := []tunnel.Info{}
	if s.Tunnels != nil {
		list = s.Tunnels.List()
	}
	reply(w, 200, list)
}

// closeTunnel drops a connected tunnel; its CLI stops instead of reconnecting.
func (s *Server) closeTunnel(w http.ResponseWriter, r *http.Request) {
	if s.Tunnels == nil || !s.Tunnels.Close(r.PathValue("id")) {
		reply(w, http.StatusNotFound, apiError{Error: "That tunnel is not connected"})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

/*
  Replay (PROJECT §6.4, Live Request Inspector): send a recorded request again, to any
  registered service or address — "does abc-2 answer this the same way abc-1 did?".

  The ring buffer keeps the method, path, host and a few headers, not bodies, so a replay
  carries no body; the login header was masked when recorded and stays out.
*/

type replayBody struct {
	To string `json:"to"` // a service id, or an http(s) URL
}

func (s *Server) replay(w http.ResponseWriter, r *http.Request) {
	rec, ok := s.Hub.Find(r.PathValue("ray"))
	if !ok {
		reply(w, http.StatusNotFound, apiError{Error: "That request has left the buffer"})
		return
	}
	var b replayBody
	if !decode(w, r, &b) {
		return
	}
	base := strings.TrimSpace(b.To)
	name := base
	skipTLS := false
	hostHeader := ""
	if svc, err := s.Store.GetService(r.Context(), base); err == nil {
		base, name, skipTLS, hostHeader = svc.URL, svc.Name, svc.SkipTLSVerify, svc.HostHeader
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Replay to a service, or to an address like http://10.0.0.5:8080"})
		return
	}
	target := strings.TrimRight(u.String(), "/") + rec.Path

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, rec.Method, target, nil)
	if err != nil {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: err.Error()})
		return
	}
	for k, v := range rec.RequestHeaders {
		if strings.EqualFold(k, "authorization") {
			continue // masked when recorded
		}
		req.Header.Set(k, v)
	}
	req.Host = rec.Host
	if hostHeader != "" {
		req.Host = hostHeader
	}
	req.Header.Set("Ayana-Replay-Of", rec.RayID)

	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if skipTLS {
		client.Transport = insecureTransport()
	}
	start := time.Now()
	res, err := client.Do(req)
	took := float64(time.Since(start).Microseconds()) / 1000
	if err != nil {
		reply(w, 200, map[string]any{"ok": false, "to": name, "url": target, "error": err.Error(), "latency_ms": took})
		return
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 16<<10))
	headers := map[string]string{}
	for _, k := range []string{"Content-Type", "Content-Length", "Cache-Control", "Location", "Server"} {
		if v := res.Header.Get(k); v != "" {
			headers[strings.ToLower(k)] = v
		}
	}
	reply(w, 200, map[string]any{
		"ok":            res.StatusCode < 500,
		"to":            name,
		"url":           target,
		"status":        res.StatusCode,
		"latency_ms":    took,
		"headers":       headers,
		"body":          string(body),
		"original":      map[string]any{"status": rec.Status, "latency_ms": rec.LatencyMs, "upstream": rec.Upstream},
		"body_replayed": false,
	})
}
