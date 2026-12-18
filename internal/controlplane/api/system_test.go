package api

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestServiceTestIsReal(t *testing.T) {
	e := newEnv(t, "")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(204)
			return
		}
		w.WriteHeader(404)
	}))
	defer up.Close()

	// A server that answers: ok, with its real status.
	_, body := e.do("POST", "/v1/services/test", map[string]any{"url": up.URL, "health_path": "/healthz", "timeout_s": 2})
	if body["ok"] != true || body["status"].(float64) != 204 {
		t.Fatalf("live server: %v", body)
	}
	// Reachable, but the health path is wrong: not ok, and the status says why.
	_, body = e.do("POST", "/v1/services/test", map[string]any{"url": up.URL, "health_path": "/nope", "timeout_s": 2})
	if body["ok"] != false || body["status"].(float64) != 404 {
		t.Fatalf("wrong path: %v", body)
	}

	// Nothing listening, written without http://: a real refusal, never a pass.
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	_, body = e.do("POST", "/v1/services/test", map[string]any{"url": addr, "health_path": "/healthz", "timeout_s": 2})
	if body["ok"] != false || body["status"].(float64) != 0 || body["error"] == nil {
		t.Fatalf("closed port must fail: %v", body)
	}
}

// ws:// and wss:// are written as http:// and https://, and the port-only test sends no HTTP.
func TestServiceTestWebSocketAddressAndPortOnly(t *testing.T) {
	e := newEnv(t, "")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	defer up.Close()

	_, body := e.do("POST", "/v1/services/test", map[string]any{"url": "ws" + strings.TrimPrefix(up.URL, "http"), "health_path": "/", "timeout_s": 2})
	if body["ok"] != true || body["status"].(float64) != 204 {
		t.Fatalf("ws:// address: %v", body)
	}

	// A socket that hangs up on HTTP: the plain test fails, the port-only one passes.
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	addr := "ws://" + ln.Addr().String()
	_, body = e.do("POST", "/v1/services/test", map[string]any{"url": addr, "health_path": "/", "timeout_s": 2})
	if body["ok"] != false {
		t.Fatalf("plain HTTP to a hang-up socket must fail: %v", body)
	}
	_, body = e.do("POST", "/v1/services/test", map[string]any{"url": addr, "health_tcp": true, "timeout_s": 2})
	if body["ok"] != true || body["tcp"] != true {
		t.Fatalf("port only: %v", body)
	}
}

// Behind the dashboard's forwarding (and Traefik), each person keeps their own IP for the
// wrong-password limit and the session list; a stranger's headers are ignored.
func TestClientIPThroughDashboard(t *testing.T) {
	s := &Server{Trusted: []string{"10.0.1.0/24"}}
	r := httptest.NewRequest("POST", "/v1/auth/login", nil)
	r.RemoteAddr = "10.0.1.7:5000"
	r.Header.Set("X-Forwarded-For", "203.0.113.9, 10.0.1.3")
	if got := s.clientIP(r); got != "203.0.113.9" {
		t.Fatalf("through trusted hops: %s", got)
	}
	r.RemoteAddr = "198.51.100.4:5000"
	if got := s.clientIP(r); got != "198.51.100.4" {
		t.Fatalf("untrusted peer's header must be ignored: %s", got)
	}
}

// The live stream opens from whatever domain the dashboard is served on (it relays /edge-api),
// as long as the token is right; without one it stays shut.
func TestLiveStreamFromAnyDashboardOrigin(t *testing.T) {
	e := newEnv(t, "master-key")
	srv := httptest.NewServer(e.api)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/v1/ws"
	opts := &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://ayana.example.com"}}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c, _, err := websocket.Dial(ctx, wsURL+"?token=master-key", opts)
	if err != nil {
		t.Fatalf("with a token, from the dashboard's own domain: %v", err)
	}
	var m map[string]any
	if err := wsjson.Read(ctx, c, &m); err != nil || m["type"] == nil {
		t.Fatalf("first message: %v %v", m, err)
	}
	c.CloseNow()

	if _, res, err := websocket.Dial(ctx, wsURL, opts); err == nil || res == nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("without a token it must be refused: %v %v", res, err)
	}
}

func TestSystemAndDNSCheck(t *testing.T) {
	e := newEnv(t, "")
	rec, body := e.do("GET", "/v1/system", nil)
	if rec.Code != 200 || body["version"] == nil || body["go"] == nil || body["config"] == nil {
		t.Fatalf("system: %d %s", rec.Code, rec.Body.String())
	}

	_, body = e.do("POST", "/v1/dns/check", map[string]string{"host": "localhost:8080"})
	addrs, _ := body["addresses"].([]any)
	if len(addrs) == 0 || body["points_here"] != false {
		t.Fatalf("localhost lookup: %v", body)
	}
	if rec, _ := e.do("POST", "/v1/dns/check", map[string]string{"host": "10.0.0.5"}); rec.Code != 422 {
		t.Fatalf("an IP needs no DNS: %d", rec.Code)
	}
	_, body = e.do("POST", "/v1/dns/check", map[string]string{"host": "surely-not-a-real-name.invalid"})
	if body["error"] == nil || !strings.Contains(body["host"].(string), "invalid") {
		t.Fatalf("unknown name: %v", body)
	}
}
