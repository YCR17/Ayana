package tunnel

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestKeepAlive(t *testing.T) {
	interval, timeout := PingInterval, PingTimeout
	PingInterval, PingTimeout = 40*time.Millisecond, 300*time.Millisecond
	defer func() { PingInterval, PingTimeout = interval, timeout }()

	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "laptop") }))
	defer local.Close()
	hub := NewHub(func(*http.Request, string) (string, bool) { return "budi", true }, nil)
	edge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == ConnectPath {
			hub.ServeHTTP(w, r)
			return
		}
		if err := hub.Forward(w, r, "tun_budi", nil); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
		}
	}))
	defer edge.Close()

	// Many ping rounds pass while idle: still linked, still answering.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = Link(ctx, LinkOptions{Edge: edge.URL, Token: "t", Tunnel: "tun_budi", Target: local.URL}) }()
	deadline := time.Now().Add(3 * time.Second)
	for !hub.Connected("tun_budi") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(15 * PingInterval)
	res, err := http.Get(edge.URL + "/x")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if !hub.Connected("tun_budi") || string(body) != "laptop" {
		t.Fatalf("after idle pings: connected=%v %d %q", hub.Connected("tun_budi"), res.StatusCode, body)
	}

	// An edge that stops answering (it never reads, so never pongs) is given up on, and Link
	// returns so the CLI can reconnect, instead of waiting forever on a dead connection.
	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = wsjson.Write(r.Context(), ws, Message{Type: "hello", Tunnel: "tun_x"})
		<-r.Context().Done()
	}))
	defer dead.Close()
	done := make(chan error, 1)
	go func() { done <- Link(ctx, LinkOptions{Edge: dead.URL, Token: "t", Tunnel: "tun_x", Target: local.URL}) }()
	select {
	case err := <-done:
		if err == nil || err == ErrClosedByEdge {
			t.Fatalf("dead edge: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a silent edge was never noticed")
	}
}

func TestConnectURL(t *testing.T) {
	for in, want := range map[string]string{
		"127.0.0.1:8080":             "ws://127.0.0.1:8080" + ConnectPath + "?tunnel=tun_dev",
		"shop.example.com/":          "ws://shop.example.com" + ConnectPath + "?tunnel=tun_dev",
		"https://edge.example.com":   "wss://edge.example.com" + ConnectPath + "?tunnel=tun_dev",
		"http://shop.localhost:8080": "ws://shop.localhost:8080" + ConnectPath + "?tunnel=tun_dev",
	} {
		if got, err := ConnectURL(in, "tun_dev"); err != nil || got != want {
			t.Errorf("%s: %s %v", in, got, err)
		}
	}
	if _, err := ConnectURL("", "tun_dev"); err == nil {
		t.Error("an empty edge must be refused")
	}
}

func TestTunnelRoundTrip(t *testing.T) {
	// The developer's local server.
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.Header().Set("X-From", "laptop")
		w.WriteHeader(201)
		_, _ = io.WriteString(w, r.Method+" "+r.URL.RequestURI()+" "+r.Header.Get("X-Dev-Route")+" "+string(b))
	}))
	defer local.Close()

	hub := NewHub(func(_ *http.Request, token string) (string, bool) { return "budi", token == "ayt_good" }, nil)
	edge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == ConnectPath {
			hub.ServeHTTP(w, r)
			return
		}
		if err := hub.Forward(w, r, "tun_budi", nil); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
		}
	}))
	defer edge.Close()

	// Before anyone links, requests get "not connected".
	res, _ := http.Get(edge.URL + "/x")
	if res.StatusCode != 502 {
		t.Fatalf("before link: %d", res.StatusCode)
	}

	// A wrong token is refused.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := Link(ctx, LinkOptions{Edge: edge.URL, Token: "nope", Tunnel: "tun_budi", Target: local.URL}); err == nil || !strings.Contains(err.Error(), "token") {
		t.Fatalf("bad token: %v", err)
	}
	// A .localhost name reaches this machine even where the resolver doesn't know it.
	shop := strings.Replace(edge.URL, "127.0.0.1", "shop.localhost", 1)
	if err := Link(ctx, LinkOptions{Edge: shop, Token: "nope", Tunnel: "tun_budi", Target: local.URL}); err == nil || !strings.Contains(err.Error(), "token") {
		t.Fatalf("shop.localhost: %v", err)
	}
	// Nothing on that port: say which port, not just "refused".
	dead := httptest.NewServer(http.NotFoundHandler())
	deadAddr := dead.Listener.Addr().String()
	dead.Close()
	if err := Link(ctx, LinkOptions{Edge: deadAddr, Token: "ayt_good", Tunnel: "tun_budi", Target: local.URL}); err == nil || !strings.Contains(err.Error(), "visitor port") {
		t.Fatalf("closed port: %v", err)
	}

	go func() {
		_ = Link(ctx, LinkOptions{Edge: edge.URL, Token: "ayt_good", Tunnel: "tun_budi", Target: local.URL})
	}()
	deadline := time.Now().Add(3 * time.Second)
	for !hub.Connected("tun_budi") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !hub.Connected("tun_budi") {
		t.Fatal("never connected")
	}

	req, _ := http.NewRequest("POST", edge.URL+"/cart?id=7", strings.NewReader(`{"qty":2}`))
	req.Header.Set("X-Dev-Route", "budi")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 201 || res.Header.Get("X-From") != "laptop" || string(body) != `POST /cart?id=7 budi {"qty":2}` {
		t.Fatalf("through the tunnel: %d %q %v", res.StatusCode, body, res.Header)
	}
	if l := hub.List(); len(l) != 1 || l[0].Who != "budi" || l[0].Requests != 1 {
		t.Fatalf("list: %+v", l)
	}

	// Closed from the dashboard: the CLI is told so, and must not reconnect.
	done := make(chan error, 1)
	go func() {
		done <- Link(ctx, LinkOptions{Edge: edge.URL, Token: "ayt_good", Tunnel: "tun_sari", Target: local.URL})
	}()
	deadline = time.Now().Add(3 * time.Second)
	for !hub.Connected("tun_sari") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !hub.Close("tun_sari") || hub.Close("tun_nobody") {
		t.Fatal("close")
	}
	select {
	case err := <-done:
		if err != ErrClosedByEdge {
			t.Fatalf("closed from the dashboard: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the CLI did not see the close")
	}

	// The laptop goes away: back to "not connected".
	cancel()
	deadline = time.Now().Add(3 * time.Second)
	for hub.Connected("tun_budi") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	res, _ = http.Get(edge.URL + "/x")
	if res.StatusCode != 502 {
		t.Fatalf("after unlink: %d", res.StatusCode)
	}
}
