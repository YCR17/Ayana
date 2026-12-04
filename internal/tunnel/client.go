package tunnel

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// LinkOptions says which edge to connect to and where to send what arrives.
type LinkOptions struct {
	Edge   string // https://edge.example.com (the visitor port)
	Token  string // a personal API token
	Tunnel string // tunnel id, e.g. tun_budi
	Target string // http://127.0.0.1:3000
	// Log is told about every request that came through, and about connects.
	Log func(line string)
}

// localhostClient sends names under .localhost to this machine, as browsers do (RFC 6761);
// Windows and some resolvers don't, so "shop.localhost:8080" would fail with "no such host".
// The name still goes out in the Host header, so the edge sees which site it was.
var localhostClient = &http.Client{Transport: &http.Transport{
	Proxy: http.ProxyFromEnvironment,
	DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		if h, port, err := net.SplitHostPort(address); err == nil && strings.HasSuffix(strings.ToLower(h), ".localhost") {
			address = net.JoinHostPort("127.0.0.1", port)
		}
		return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, network, address)
	},
	TLSClientConfig: &tls.Config{}, // https://shop.localhost keeps its name for SNI and checks
}}

func hostOf(wsURL string) string {
	if u, err := url.Parse(wsURL); err == nil {
		if u.Port() == "" {
			if u.Scheme == "wss" {
				return u.Host + ":443"
			}
			return u.Host + ":80"
		}
		return u.Host
	}
	return wsURL
}

// ErrClosedByEdge means someone closed this tunnel from the dashboard; don't reconnect.
var ErrClosedByEdge = errors.New("the tunnel was closed from the dashboard")

// ConnectURL is the WebSocket address of the hub on an edge.
func ConnectURL(edge, tunnel string) (string, error) {
	edge = strings.TrimRight(strings.TrimSpace(edge), "/")
	if edge != "" && !strings.Contains(edge, "://") {
		edge = "http://" + edge // "127.0.0.1:8080" or "shop.example.com" written without a scheme
	}
	u, err := url.Parse(edge)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("write the edge as a URL, like https://edge.example.com")
	}
	switch u.Scheme {
	case "https", "wss":
		u.Scheme = "wss"
	default:
		u.Scheme = "ws"
	}
	u.Path = ConnectPath
	u.RawQuery = url.Values{"tunnel": {tunnel}}.Encode()
	return u.String(), nil
}

// Link connects once and serves requests until the connection ends or ctx is done.
func Link(ctx context.Context, o LinkOptions) error {
	addr, err := ConnectURL(o.Edge, o.Tunnel)
	if err != nil {
		return err
	}
	ws, resp, err := websocket.Dial(ctx, addr, &websocket.DialOptions{HTTPClient: localhostClient, HTTPHeader: http.Header{"Authorization": {"Bearer " + o.Token}}})
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return errors.New("the edge refused the token: make one in the dashboard under Profile → Personal API tokens")
		}
		if resp != nil && resp.StatusCode == http.StatusNotFound {
			return fmt.Errorf("%s answers, but it is not an Ayana edge's visitor port (got 404)", o.Edge)
		}
		if strings.Contains(err.Error(), "refused") {
			return fmt.Errorf("nothing answers at %s; give the edge's visitor port, the one ayana runs with -proxy (for example 127.0.0.1:8080)", hostOf(addr))
		}
		return err
	}
	defer ws.CloseNow()
	ws.SetReadLimit(MaxBody*2 + 1<<20)
	stop := make(chan struct{})
	defer close(stop)
	go keepAlive(ws, stop)
	logf := func(f string, a ...any) {
		if o.Log != nil {
			o.Log(fmt.Sprintf(f, a...))
		}
	}

	target := strings.TrimRight(o.Target, "/")
	client := &http.Client{Timeout: RequestTimeout, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var wmu sync.Mutex
	send := func(m Message) {
		wmu.Lock()
		defer wmu.Unlock()
		wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		_ = wsjson.Write(wctx, ws, m)
	}

	for {
		var m Message
		if err := wsjson.Read(ctx, ws, &m); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
				return ErrClosedByEdge
			}
			return fmt.Errorf("connection to the edge ended: %w", err)
		}
		switch m.Type {
		case "hello":
			logf("linked: tunnel %s → %s", m.Tunnel, target)
		case "request":
			go func(m Message) {
				start := time.Now()
				body, _ := base64.StdEncoding.DecodeString(m.Body)
				req, err := http.NewRequestWithContext(ctx, m.Method, target+m.Path, bytes.NewReader(body))
				if err != nil {
					send(Message{Type: "error", ID: m.ID, Error: err.Error()})
					return
				}
				for k, v := range m.Headers {
					req.Header[k] = v
				}
				res, err := client.Do(req)
				if err != nil {
					logf("%s %s → not answered (%s)", m.Method, m.Path, err)
					send(Message{Type: "error", ID: m.ID, Error: "the local server did not answer: " + err.Error()})
					return
				}
				out, _ := io.ReadAll(io.LimitReader(res.Body, MaxBody))
				res.Body.Close()
				logf("%s %s → %d in %d ms", m.Method, m.Path, res.StatusCode, time.Since(start).Milliseconds())
				send(Message{Type: "response", ID: m.ID, Status: res.StatusCode, Headers: res.Header, Body: base64.StdEncoding.EncodeToString(out)})
			}(m)
		}
	}
}
