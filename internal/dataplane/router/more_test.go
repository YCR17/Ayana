package router

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ayana/pkg/config"
)

// one builds a site whose only step before the service is step.
func one(t *testing.T, step config.Node, h http.HandlerFunc) *Router {
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	step.ID = "st"
	rt, _ := setup(t, graph([]config.Node{step, {ID: "u", Kind: config.NodeUpstream, Address: s.URL}},
		edge("e1", "router", "st"), edge("e2", "st", "u")))
	return rt
}

func ok(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) }

func TestAllowOnly(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeAllow, AllowIPs: []string{"192.0.2.0/24"}}, ok)
	if rec := from(rt, "192.0.2.7", "/"); rec.Code != 200 {
		t.Fatalf("a listed address gets in: %d", rec.Code)
	}
	if rec := from(rt, "198.51.100.1", "/"); rec.Code != http.StatusForbidden {
		t.Fatalf("any other is turned away: %d", rec.Code)
	}
}

func TestSignedLinks(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeSigned, Secret: "0123456789abcdef"}, ok)
	code := func(target string) int { return from(rt, "192.0.2.1", target).Code }
	if got := code("/f/a.zip?" + config.SignedQuery("0123456789abcdef", "/f/a.zip", time.Hour)); got != 200 {
		t.Fatalf("a signed link: %d", got)
	}
	for name, target := range map[string]string{
		"no signature": "/f/a.zip",
		"another path": "/f/b.zip?" + config.SignedQuery("0123456789abcdef", "/f/a.zip", time.Hour),
		"another key":  "/f/a.zip?" + config.SignedQuery("something-else-here", "/f/a.zip", time.Hour),
		"ran out":      "/f/a.zip?" + config.SignedQuery("0123456789abcdef", "/f/a.zip", -time.Minute),
	} {
		if got := code(target); got != http.StatusForbidden {
			t.Errorf("%s: %d", name, got)
		}
	}
}

func TestWebhookSignatures(t *testing.T) {
	const key = "whsec_test"
	body := []byte(`{"a":1}`)
	now := time.Now()
	sum := func(s string) string {
		m := hmac.New(sha256.New, []byte(key))
		m.Write([]byte(s))
		return hex.EncodeToString(m.Sum(nil))
	}
	ts := strconv.FormatInt(now.Unix(), 10)
	mid := sha512.Sum512([]byte("o1" + "200" + "10.00" + key))
	for name, c := range map[string]struct {
		node config.Node
		h    http.Header
		body []byte
	}{
		"github":   {config.Node{Scheme: "github"}, http.Header{"X-Hub-Signature-256": {"sha256=" + sum(string(body))}}, body},
		"stripe":   {config.Node{Scheme: "stripe"}, http.Header{"Stripe-Signature": {"t=" + ts + ",v1=" + sum(ts+"."+string(body))}}, body},
		"hmac":     {config.Node{Scheme: "hmac", SigHeader: "X-Sig"}, http.Header{"X-Sig": {sum(string(body))}}, body},
		"midtrans": {config.Node{Scheme: "midtrans"}, http.Header{}, []byte(`{"order_id":"o1","status_code":"200","gross_amount":"10.00","signature_key":"` + hex.EncodeToString(mid[:]) + `"}`)},
	} {
		c.node.Secret = key
		if !webhookSigned(c.node, c.h, c.body, now) {
			t.Errorf("%s: a signed call is refused", name)
		}
		c.node.Secret = "another"
		if webhookSigned(c.node, c.h, c.body, now) {
			t.Errorf("%s: a call signed with another key gets in", name)
		}
	}
}

func TestWebhookStep(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeWebhook, Scheme: "hmac", SigHeader: "X-Sig", Secret: "k"},
		func(w http.ResponseWriter, r *http.Request) { _, _ = io.Copy(w, r.Body) })
	m := hmac.New(sha256.New, []byte("k"))
	m.Write([]byte("payload"))
	send := func(sig string, size int64) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "http://shop.example.com/hook", strings.NewReader("payload"))
		req.ContentLength = size
		req.Header.Set("X-Sig", sig)
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, req)
		return rec
	}
	for _, size := range []int64{7, -1} { // a known size, and a body sent in pieces
		if rec := send(hex.EncodeToString(m.Sum(nil)), size); rec.Code != 200 || rec.Body.String() != "payload" {
			t.Fatalf("size %d: the service gets the same bytes: %d %q", size, rec.Code, rec.Body)
		}
	}
	if rec := send("00", 7); rec.Code != http.StatusForbidden {
		t.Fatalf("a bad signature: %d", rec.Code)
	}
}

func TestQueue(t *testing.T) {
	enter, leave := make(chan struct{}), make(chan struct{})
	rt := one(t, config.Node{Kind: config.NodeQueue, MaxActive: 1, TimeoutMs: 20}, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/q" {
			return // the health check
		}
		enter <- struct{}{}
		<-leave
	})
	first := make(chan int)
	go func() { first <- from(rt, "192.0.2.1", "/q").Code }()
	<-enter
	if got := from(rt, "192.0.2.2", "/q").Code; got != http.StatusServiceUnavailable {
		t.Fatalf("no place after waiting: %d", got)
	}
	close(leave)
	if got := <-first; got != 200 {
		t.Fatalf("the one inside: %d", got)
	}
	go func() { <-enter }()
	if got := from(rt, "192.0.2.3", "/q").Code; got != 200 {
		t.Fatalf("the place is free again: %d", got)
	}
}

func TestStaleAnswerWhenTheServiceFails(t *testing.T) {
	var down atomic.Bool
	rt := one(t, config.Node{Kind: config.NodeCache, CacheTTLS: 1, CacheStaleS: 3600}, func(w http.ResponseWriter, _ *http.Request) {
		if down.Load() {
			w.Header().Set("X-Broken", "yes")
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte("good"))
	})
	if got := from(rt, "192.0.2.1", "/p").Body.String(); got != "good" {
		t.Fatalf("first answer: %q", got)
	}
	down.Store(true)
	time.Sleep(1100 * time.Millisecond)
	rec := from(rt, "192.0.2.1", "/p")
	if rec.Code != 200 || rec.Body.String() != "good" || rec.Header().Get("Ayana-Cache") != "STALE" || rec.Header().Get("X-Broken") != "" {
		t.Fatalf("the older answer stands in: %d %q %v", rec.Code, rec.Body, rec.Header())
	}
	if got := from(rt, "192.0.2.1", "/never-seen").Code; got != http.StatusBadGateway {
		t.Fatalf("nothing to stand in: %d", got)
	}
}

func TestQueryStep(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeQuery, RemoveQuery: []string{"utm_*", "x"}, SetQuery: map[string]string{"v": "2"}},
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(r.URL.RawQuery)) })
	if got := from(rt, "192.0.2.1", "/?utm_source=a&utm_medium=b&x=1&keep=y&v=1").Body.String(); got != "keep=y&v=2" {
		t.Fatalf("query: %q", got)
	}
}
