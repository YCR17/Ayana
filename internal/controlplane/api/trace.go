package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"time"
)

/*
  What the Topology map asks beyond live numbers:

  - POST /v1/domains/{id}/trace sends one real test request through the edge, exactly as a
    visitor's would go (checks, route, service, error cleaner), and says what happened to it:
    the status, which check stopped it, the cables it took. The request is real: it reaches
    the service and shows up in Requests, marked with the Ayana-Test header.
  - GET /v1/domains/{id}/edges/{edge}/requests lists recent requests that went along one cable.
  - GET /v1/history/traffic is the last hour, minute by minute, to replay the map.
*/

type traceBody struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
}

func (s *Server) trace(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.GetDomain(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	var b traceBody
	if !decode(w, r, &b) {
		return
	}
	method := strings.ToUpper(strings.TrimSpace(b.Method))
	if method == "" {
		method = http.MethodGet
	}
	path := strings.TrimSpace(b.Path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	host := d.Host
	if strings.HasPrefix(host, "*.") {
		host = "test" + host[1:] // a wildcard site answers any name under it
	}
	if d.CatchAll() {
		host = "unlisted.invalid" // a name no site can have: .invalid is reserved
	}

	// A site with a certificate is visited over HTTPS: the test arrives that way too, or the
	// edge would only answer with its redirect to HTTPS.
	scheme := "http"
	if d.CertMode() != "none" {
		scheme = "https"
	}
	req := httptest.NewRequest(method, scheme+"://"+host+path, nil)
	req.Host = host
	// From the dashboard, not a proxy: Ayana takes the request at face value.
	req.RemoteAddr = "192.0.2.10:" + strconv.Itoa(40000+int(time.Now().UnixNano()%20000))
	for k, v := range b.Headers {
		if k = strings.TrimSpace(k); k != "" && !strings.EqualFold(k, "Host") {
			req.Header.Set(k, v)
		}
	}
	req.Header.Set("Ayana-Test", "dashboard")
	if req.Header.Get("User-Agent") == "" {
		req.Header.Set("User-Agent", "ayana-test/1")
	}

	rec := httptest.NewRecorder()
	start := time.Now()
	s.Router.ServeHTTP(rec, req)
	took := time.Since(start)

	res := rec.Result()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	out := map[string]any{
		"status":     res.StatusCode,
		"ms":         took.Milliseconds(),
		"ray_id":     res.Header.Get("Ayana-Ray"),
		"headers":    flatHeaders(res.Header),
		"body":       string(body),
		"truncated":  rec.Body.Len() > len(body),
		"edges":      []string{},
		"blocked":    "",
		"upstream":   "",
		"cache":      "",
		"sanitized":  false,
		"rewrites":   0,
		"site_found": true,
	}
	if record, ok := s.Hub.Find(res.Header.Get("Ayana-Ray")); ok {
		if record.Edges != nil {
			out["edges"] = record.Edges
		}
		out["blocked"], out["upstream"], out["cache"], out["sanitized"], out["rewrites"] = record.Blocked, record.Upstream, record.Cache, record.Sanitized, record.Rewrites
		out["site_found"] = record.DomainID != ""
	}
	reply(w, 200, out)
}

func flatHeaders(h http.Header) map[string]string {
	out := make(map[string]string, len(h))
	for k, v := range h {
		out[k] = strings.Join(v, ", ")
	}
	return out
}

func (s *Server) edgeRequests(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 200 {
		limit = 20
	}
	reply(w, 200, s.Hub.Through(r.PathValue("id"), r.PathValue("edge"), limit))
}

func (s *Server) trafficHistory(w http.ResponseWriter, r *http.Request) {
	reply(w, 200, s.Hub.History())
}
