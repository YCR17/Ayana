package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"ayana/pkg/config"
)

/* Steps that watch and change nothing: a tap that records requests while someone is debugging,
and an alert that says when answers go wrong. What they know lives in memory, per step. */

const (
	tapKeep    = 100      // requests kept per step, newest first
	tapBody    = 16 << 10 // of each body
	tapMaxTime = 30 * time.Minute
)

// TapEntry is one request a tap saw. Passwords, tokens, keys and cookies are masked.
type TapEntry struct {
	At             time.Time   `json:"at"`
	Ray            string      `json:"ray"`
	Method         string      `json:"method"`
	URL            string      `json:"url"`
	Headers        http.Header `json:"headers"`
	Body           string      `json:"body,omitempty"`
	Status         int         `json:"status"`
	ResponseHeader http.Header `json:"response_headers"`
	ResponseBody   string      `json:"response_body,omitempty"`
}

type tapState struct {
	until   time.Time
	entries []TapEntry
}

// watchers is what tap, alert and canary steps remember, keyed "site/step".
type watchers struct {
	mu       sync.Mutex
	taps     map[string]*tapState
	alerts   map[string]*alertState
	canaries map[string]*canaryState // keyed "site/step/cable"
}

// StartTap records what passes a tap step for a while (at most 30 minutes), from empty.
func (rt *Router) StartTap(siteID, stepID string, d time.Duration) time.Time {
	until := time.Now().Add(max(min(d, tapMaxTime), time.Minute))
	rt.watch.mu.Lock()
	defer rt.watch.mu.Unlock()
	if rt.watch.taps == nil {
		rt.watch.taps = map[string]*tapState{}
	}
	rt.watch.taps[siteID+"/"+stepID] = &tapState{until: until}
	return until
}

// StopTap ends the recording and forgets what it saw.
func (rt *Router) StopTap(siteID, stepID string) {
	rt.watch.mu.Lock()
	defer rt.watch.mu.Unlock()
	delete(rt.watch.taps, siteID+"/"+stepID)
}

// Tapped is what a tap step has recorded, and until when it records.
func (rt *Router) Tapped(siteID, stepID string) (time.Time, []TapEntry) {
	rt.watch.mu.Lock()
	defer rt.watch.mu.Unlock()
	s := rt.watch.taps[siteID+"/"+stepID]
	if s == nil {
		return time.Time{}, []TapEntry{}
	}
	return s.until, append([]TapEntry{}, s.entries...)
}

func (rt *Router) tapStep(x *exchange, n *node, retryable bool) bool {
	key := x.site.d.ID + "/" + n.cfg.ID
	rt.watch.mu.Lock()
	s := rt.watch.taps[key]
	on := s != nil && time.Now().Before(s.until)
	rt.watch.mu.Unlock()
	if !on {
		return rt.next(x, n, retryable)
	}
	e := TapEntry{At: time.Now(), Ray: x.rec.RayID, Method: x.r.Method, URL: maskForm(x.r.URL.RequestURI()), Headers: maskHeaders(x.r.Header)}
	if x.body == nil {
		if x.r.ContentLength != 0 && x.r.Body != nil && x.r.Body != http.NoBody {
			e.Body = "(too big to record)"
		}
	} else {
		e.Body = shown(x.body, x.r.Header)
	}
	orig := x.w
	w := &tapWriter{statusWriter: statusWriter{ResponseWriter: orig}}
	x.w = w
	failed := rt.next(x, n, retryable)
	x.w = orig
	if failed && retryable && w.status == 0 {
		return failed // nothing was answered: the attempt that does will be recorded
	}
	e.Status = w.Status()
	e.ResponseHeader = maskHeaders(w.Header())
	e.ResponseBody = shown(w.kept.Bytes(), w.Header())
	rt.watch.mu.Lock()
	defer rt.watch.mu.Unlock()
	if rt.watch.taps[key] == s {
		s.entries = append([]TapEntry{e}, s.entries[:min(len(s.entries), tapKeep-1)]...)
	}
	return failed
}

// tapWriter keeps the start of an answer as it goes by.
type tapWriter struct {
	statusWriter
	kept bytes.Buffer
}

func (w *tapWriter) Write(p []byte) (int, error) {
	if room := tapBody + 1 - w.kept.Len(); room > 0 {
		w.kept.Write(p[:min(len(p), room)])
	}
	return w.statusWriter.Write(p)
}

/* ---- masking ---- */

var sensitive = regexp.MustCompile(`(?i)pass|secret|token|key|auth|cookie|signature|^sig$|session|credential|^pin$|otp|cvv|card`)

const masked = "•••"

func maskHeaders(h http.Header) http.Header {
	out := http.Header{}
	for k, vs := range h {
		if sensitive.MatchString(k) {
			out[k] = []string{masked}
			continue
		}
		for _, v := range vs {
			out[k] = append(out[k], maskForm(v)) // a Location or Referer can carry a token in its query
		}
	}
	return out
}

var pair = regexp.MustCompile(`(^|[?&])([^=&?#]+)=([^&#]*)`)

// maskForm masks the sensitive values of a query string or a form body.
func maskForm(s string) string {
	return pair.ReplaceAllStringFunc(s, func(m string) string {
		p := pair.FindStringSubmatch(m)
		name, err := url.QueryUnescape(p[2])
		if err != nil {
			name = p[2]
		}
		if !sensitive.MatchString(name) {
			return m
		}
		return p[1] + p[2] + "=" + masked
	})
}

// A value in JSON too broken (or cut off) to parse.
var jsonPair = regexp.MustCompile(`"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|\{.*|\[.*|[^,}\]\s]+)`)

func maskJSON(v any) any {
	switch t := v.(type) {
	case map[string]any:
		for k, inner := range t {
			if sensitive.MatchString(k) {
				t[k] = masked
			} else {
				t[k] = maskJSON(inner)
			}
		}
	case []any:
		for i := range t {
			t[i] = maskJSON(t[i])
		}
	}
	return v
}

// shown is a body as a tap may keep it: text only, cut at the limit, secrets masked.
func shown(b []byte, h http.Header) string {
	if len(b) == 0 {
		return ""
	}
	if enc := h.Get("Content-Encoding"); enc != "" && enc != "identity" {
		return "(compressed with " + enc + ", not shown)"
	}
	cut := len(b) > tapBody
	if cut {
		b = b[:tapBody]
		for i := 0; i < utf8.UTFMax && !utf8.Valid(b); i++ {
			b = b[:len(b)-1]
		}
	}
	if !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		return "(not text, not shown)"
	}
	s := string(b)
	ct := strings.ToLower(h.Get("Content-Type"))
	var v any
	switch {
	case strings.Contains(ct, "multipart/"):
		return "(a form with files, not shown)"
	case strings.Contains(ct, "x-www-form-urlencoded"):
		s = maskForm(s)
	case !cut && json.Unmarshal(b, &v) == nil:
		out, _ := json.Marshal(maskJSON(v))
		s = string(out)
	default:
		s = jsonPair.ReplaceAllStringFunc(s, func(m string) string {
			p := jsonPair.FindStringSubmatch(m)
			if !sensitive.MatchString(p[1]) {
				return m
			}
			return `"` + p[1] + `"` + p[2] + `"` + masked + `"`
		})
	}
	if cut {
		s += "\n… (cut)"
	}
	return s
}

/* ---- alerts ---- */

const (
	alertWindow = 60 // seconds looked at
	alertFew    = 5  // fewer requests than this say nothing
	alertQuiet  = 5 * time.Minute
)

type alertState struct {
	sec      [alertWindow]int64 // which second each slot counts
	all, bad [alertWindow]int
	firing   bool
	told     time.Time // when the last alert went out
}

// count adds one answer and reports the last minute.
func (a *alertState) count(now time.Time, bad bool) (all, wrong int) {
	s := now.Unix()
	i := s % alertWindow
	if a.sec[i] != s {
		a.sec[i], a.all[i], a.bad[i] = s, 0, 0
	}
	a.all[i]++
	if bad {
		a.bad[i]++
	}
	for j := range a.sec {
		if s-a.sec[j] < alertWindow {
			all += a.all[j]
			wrong += a.bad[j]
		}
	}
	return all, wrong
}

// judge decides what to say after an answer: "" nothing.
func (a *alertState) judge(now time.Time, bad, gone bool, percent int) string {
	all, wrong := a.count(now, bad)
	high := all >= alertFew && wrong*100 >= percent*all
	switch {
	case !a.firing && (high || gone) && now.Sub(a.told) >= alertQuiet:
		a.firing, a.told = true, now
		if gone {
			return "the service is unreachable"
		}
		return fmt.Sprintf("%d of the last %d requests failed", wrong, all)
	case a.firing && !gone && !bad && !high && all >= alertFew:
		a.firing = false
		return "recovered"
	}
	return ""
}

func (rt *Router) alertStep(x *exchange, n *node, retryable bool) bool {
	gone := len(n.out) == 1 && !rt.reachable(n.out[0].to, time.Now())
	orig := x.w
	w := &statusWriter{ResponseWriter: orig}
	x.w = w
	failed := rt.next(x, n, retryable)
	x.w = orig
	if x.r.Context().Err() != nil {
		return failed // the visitor left: nothing went wrong here
	}
	bad := w.Status() >= 500 || failed && w.status == 0
	percent := n.cfg.ErrorPercent
	if percent <= 0 {
		percent = 20
	}
	key := x.site.d.ID + "/" + n.cfg.ID
	rt.watch.mu.Lock()
	if rt.watch.alerts == nil {
		rt.watch.alerts = map[string]*alertState{}
	}
	a := rt.watch.alerts[key]
	if a == nil {
		a = &alertState{}
		rt.watch.alerts[key] = a
	}
	say := a.judge(time.Now(), bad, gone, percent)
	rt.watch.mu.Unlock()
	if say != "" {
		cfg, text := n.cfg, "Ayana · "+x.site.d.Host+": "+say
		go func() {
			if err := SendAlert(context.Background(), cfg, text); err != nil {
				slog.Warn("alert not sent", "site", cfg.ID, "err", err)
			}
		}()
	}
	return failed
}

var telegramAPI = "https://api.telegram.org"

// SendAlert says text where an alert step sends it. Errors never carry the address: a webhook
// address or a bot token in it is a secret.
func SendAlert(ctx context.Context, c config.Node, text string) error {
	to := c.Address
	body := map[string]any{"text": text}
	switch c.AlertVia {
	case "discord":
		body = map[string]any{"content": text}
	case "telegram":
		to = telegramAPI + "/bot" + c.Secret + "/sendMessage"
		body["chat_id"] = c.ChatID
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, to, bytes.NewReader(b))
	if err != nil {
		return errors.New("the address is not one that can be called")
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := askClient.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("could not reach it: %w", err)
	}
	res.Body.Close()
	if res.StatusCode > 299 {
		return fmt.Errorf("it answered %d", res.StatusCode)
	}
	return nil
}
