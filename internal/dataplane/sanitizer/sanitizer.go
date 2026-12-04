package sanitizer

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/andybalholm/brotli"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"

	"ayana/pkg/config"
)

const maxBuffer = 1 << 20 // bodies larger than 1 MiB pass through untouched

// Writer wraps the response. Responses no rule names stream straight through; a response whose
// status and content type match a rule is held in memory, cleaned, then written.
type Writer struct {
	http.ResponseWriter
	rules   []config.SanitizerRule
	masking config.Masking
	rayID   string

	status    int
	rule      *config.SanitizerRule
	buf       bytes.Buffer
	overflow  bool
	committed bool

	// for the Requests tab
	Raw, Clean string
	Sanitized  bool
}

func Wrap(w http.ResponseWriter, rules []config.SanitizerRule, m config.Masking, rayID string) *Writer {
	return &Writer{ResponseWriter: w, rules: rules, masking: m, rayID: rayID}
}

// Status is the status the client will get (or got).
func (w *Writer) Status() int {
	if w.status == 0 {
		return http.StatusOK
	}
	return w.status
}

func (w *Writer) WriteHeader(code int) {
	if w.status != 0 {
		return
	}
	w.status = code
	// A rule names its statuses, errors or not: one on 200 cleans successful answers too.
	ct := w.Header().Get("Content-Type")
	for i := range w.rules {
		if matches(&w.rules[i], code, ct) {
			w.rule = &w.rules[i]
			return // hold headers until Finish
		}
	}
	w.committed = true
	w.ResponseWriter.WriteHeader(code)
}

func (w *Writer) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(http.StatusOK)
	}
	if w.rule == nil {
		return w.ResponseWriter.Write(p)
	}
	if !w.overflow && w.buf.Len()+len(p) <= maxBuffer {
		return w.buf.Write(p)
	}
	// Too big to clean: give up on this one and stream what we have.
	if !w.overflow {
		w.overflow = true
		w.ResponseWriter.WriteHeader(w.status)
		w.committed = true
		if _, err := w.ResponseWriter.Write(w.buf.Bytes()); err != nil {
			return 0, err
		}
		w.buf.Reset()
	}
	return w.ResponseWriter.Write(p)
}

// Flush lets streamed responses (SSE) through as they come.
func (w *Writer) Flush() {
	if w.rule != nil && !w.overflow {
		return
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *Writer) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Finish writes a held response, cleaned. Call it once the handler is done.
func (w *Writer) Finish() {
	if w.rule == nil || w.overflow || w.committed {
		return
	}
	h := w.Header()
	raw := decode(w.buf.Bytes(), h.Get("Content-Encoding"))
	// Mask the backend's body first, so values Ayana adds (the ray ID) stay intact.
	clean, ctype := apply(w.rule, mask(raw, w.masking), w.rayID)

	w.Raw, w.Clean, w.Sanitized = string(raw), string(clean), true
	h.Del("Content-Encoding")
	h.Del("Content-Length")
	h.Del("ETag")
	h.Set("Content-Type", ctype)
	h.Set("Content-Length", strconv.Itoa(len(clean)))
	w.committed = true
	w.ResponseWriter.WriteHeader(w.status)
	_, _ = w.ResponseWriter.Write(clean)
}

func matches(r *config.SanitizerRule, status int, ct string) bool {
	hit := false
	for _, s := range r.MatchStatus {
		if s == status {
			hit = true
			break
		}
	}
	if !hit {
		return false
	}
	return r.MatchContentType == "" || strings.HasPrefix(strings.ToLower(ct), strings.ToLower(r.MatchContentType))
}

func decode(b []byte, enc string) []byte {
	var rd io.Reader
	switch strings.ToLower(strings.TrimSpace(enc)) {
	case "gzip":
		zr, err := gzip.NewReader(bytes.NewReader(b))
		if err != nil {
			return b
		}
		rd = zr
	case "br":
		rd = brotli.NewReader(bytes.NewReader(b))
	default:
		return b
	}
	out, err := io.ReadAll(io.LimitReader(rd, maxBuffer*4))
	if err != nil {
		return b
	}
	return out
}

func apply(r *config.SanitizerRule, body []byte, rayID string) ([]byte, string) {
	switch r.Action {
	case "rewrite":
		ct := r.RewriteType
		if ct == "" {
			ct = "text/html; charset=utf-8"
		}
		out := r.RewriteBody
		if out == "" {
			out = "<!doctype html><title>Something went wrong</title><p>We could not load this page. Reference {{request.ray_id}}.</p>"
		}
		return []byte(strings.ReplaceAll(out, "{{request.ray_id}}", rayID)), ct
	case "allowlist":
		out := []byte("{}")
		for _, k := range r.AllowKeys {
			if k == "ray_id" {
				out, _ = sjson.SetBytes(out, "ray_id", rayID)
				continue
			}
			if v := gjson.GetBytes(body, k); v.Exists() {
				out, _ = sjson.SetRawBytes(out, k, []byte(v.Raw))
			}
		}
		return out, "application/json"
	case "mutate_json":
		if !gjson.ValidBytes(body) {
			return body, "application/json"
		}
		out := body
		for _, op := range r.Operations {
			val := strings.ReplaceAll(op.Value, "{{request.ray_id}}", rayID)
			switch op.Op {
			case "delete":
				out, _ = sjson.DeleteBytes(out, op.Path)
			case "replace":
				if gjson.GetBytes(out, op.Path).Exists() {
					out, _ = sjson.SetBytes(out, op.Path, val)
				}
			case "inject":
				out, _ = sjson.SetBytes(out, op.Path, val)
			}
		}
		return out, "application/json"
	}
	return body, "application/json"
}

var (
	cardRe  = regexp.MustCompile(`\b(\d{4})[ -]?\d{4}[ -]?\d{4}[ -]?(\d{4})\b`)
	tokenRe = regexp.MustCompile(`(?i)(bearer\s+)[a-z0-9._~+/=-]{12,}|("(?:password|passwd|secret|api_?key|token|access_token)"\s*:\s*")[^"]*(")`)
	emailRe = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)
	phoneRe = regexp.MustCompile(`(^|[^\w+])(\+?\d[\d -]{8,}\d)\b`) // not digits inside hex IDs
)

// mask hides card numbers, tokens and personal data in a cleaned body.
func mask(b []byte, m config.Masking) []byte {
	if !m.Enabled {
		return b
	}
	if m.MaskCards {
		b = cardRe.ReplaceAll(b, []byte("$1 •••• •••• $2"))
	}
	if m.MaskTokens {
		b = tokenRe.ReplaceAllFunc(b, func(s []byte) []byte {
			sub := tokenRe.FindSubmatch(s)
			if len(sub[1]) > 0 {
				return append(append([]byte{}, sub[1]...), "••••••"...)
			}
			return append(append(append([]byte{}, sub[2]...), "••••••"...), sub[3]...)
		})
	}
	if m.MaskPII {
		b = emailRe.ReplaceAll(b, []byte("•••@•••"))
		b = phoneRe.ReplaceAll(b, []byte("$1•••"))
	}
	return b
}
