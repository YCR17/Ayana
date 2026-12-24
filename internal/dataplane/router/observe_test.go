package router

import (
	"crypto/sha256"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"ayana/pkg/config"
)

func TestTap(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeTap}, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.Header().Set("Set-Cookie", "session=abc")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"got":` + strconv.Itoa(len(b)) + `,"access_token":"xyz"}`))
	})
	send := func() {
		r := httptest.NewRequest("POST", "http://shop.example.com/login?next=/a&api_key=k1", strings.NewReader(`{"user":"sari","password":"hunter2"}`))
		r.Header.Set("Authorization", "Bearer s3cret")
		r.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, r)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "xyz") {
			t.Fatalf("a tap changes nothing: %d %q", rec.Code, rec.Body)
		}
	}
	send()
	var site string // the id the test's site was given
	for _, s := range rt.table.Load().hosts {
		site = s.d.ID
	}
	if _, got := rt.Tapped(site, "st"); len(got) != 0 {
		t.Fatal("nothing is recorded until asked")
	}
	rt.StartTap(site, "st", time.Minute)
	send()
	_, got := rt.Tapped(site, "st")
	if len(got) != 1 {
		t.Fatalf("one request recorded, got %d", len(got))
	}
	e := got[0]
	all := e.URL + e.Body + e.ResponseBody + strings.Join(e.Headers["Authorization"], "") + strings.Join(e.ResponseHeader["Set-Cookie"], "")
	for _, secret := range []string{"hunter2", "s3cret", "k1", "xyz", "abc"} {
		if strings.Contains(all, secret) {
			t.Errorf("%q was not masked: %s", secret, all)
		}
	}
	if !strings.Contains(e.Body, "sari") || !strings.Contains(e.URL, "next=/a") || e.Status != 200 {
		t.Errorf("the rest is kept: %+v", e)
	}
	if s := shown([]byte(`{"password":"hunter2`), http.Header{}); strings.Contains(s, "hunter2") {
		t.Errorf("a cut-off body is masked too: %s", s)
	}
}

func TestAlert(t *testing.T) {
	said := make(chan string, 4)
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		said <- string(b)
	}))
	defer hook.Close()
	status := 200
	rt := one(t, config.Node{Kind: config.NodeAlert, Address: hook.URL, ErrorPercent: 50},
		func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/a" {
				w.WriteHeader(status)
			}
		})
	heard := func() string {
		select {
		case s := <-said:
			return s
		case <-time.After(5 * time.Second):
			return ""
		}
	}
	status = 500
	for range alertFew {
		if rec := from(rt, "192.0.2.1", "/a"); rec.Code != 500 {
			t.Fatalf("an alert changes nothing: %d", rec.Code)
		}
	}
	if s := heard(); !strings.Contains(s, "failed") {
		t.Fatalf("it says so: %q", s)
	}
	status = 200
	for range 3 * alertFew {
		from(rt, "192.0.2.1", "/a")
	}
	if s := heard(); !strings.Contains(s, "recovered") {
		t.Fatalf("and when it is over: %q", s)
	}
	select {
	case s := <-said:
		t.Fatalf("once each: %q", s)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestBotCheck(t *testing.T) {
	rt := one(t, config.Node{Kind: config.NodeBotCheck, AllowCrawlers: true}, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("app")) })
	send := func(method, ua, cookie string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://shop.example.com/", nil)
		r.Header.Set("User-Agent", ua)
		r.Header.Set("Accept-Language", "id")
		if cookie != "" {
			r.Header.Set("Cookie", cookie)
		}
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, r)
		return rec
	}
	const person = "Mozilla/5.0 (Windows NT 10.0) Firefox/140.0"
	if rec := send("GET", person, ""); rec.Body.String() != "app" {
		t.Fatalf("an ordinary browser passes untouched: %d", rec.Code)
	}
	if rec := send("GET", "Mozilla/5.0 (compatible; Googlebot/2.1)", ""); rec.Body.String() != "app" {
		t.Fatalf("a search engine passes: %d", rec.Code)
	}
	rec := send("GET", "curl/8.0", "")
	m := regexp.MustCompile(`var seed="([^"]+)"`).FindStringSubmatch(rec.Body.String())
	if rec.Code != 403 || m == nil {
		t.Fatalf("a script gets the check: %d", rec.Code)
	}
	if rec := send("POST", "curl/8.0", ""); rec.Code != 403 || strings.Contains(rec.Body.String(), "<html") {
		t.Fatalf("no page for a POST: %d %q", rec.Code, rec.Body)
	}
	n := 0
	for {
		if sum := sha256.Sum256([]byte(m[1] + ":" + strconv.Itoa(n))); sum[0] == 0 && sum[1] == 0 {
			break
		}
		n++
	}
	pass := botCookie + "=" + m[1] + ":" + strconv.Itoa(n)
	if rec := send("GET", "curl/8.0", pass); rec.Body.String() != "app" {
		t.Fatalf("with the work done it passes: %d", rec.Code)
	}
	if rec := send("GET", "python-requests/2", pass); rec.Code != 403 {
		t.Fatalf("a pass is for one browser only: %d", rec.Code)
	}
}
