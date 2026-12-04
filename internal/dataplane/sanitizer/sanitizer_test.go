package sanitizer

import (
	"bytes"
	"compress/gzip"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/tidwall/gjson"

	"ayana/pkg/config"
)

var rule = config.SanitizerRule{
	MatchStatus:      []int{500, 502, 503},
	MatchContentType: "application/json",
	Action:           "mutate_json",
	Operations: []config.Operation{
		{Op: "replace", Path: "message", Value: "Layanan sedang dalam pemeliharaan."},
		{Op: "delete", Path: "stack_trace"},
		{Op: "inject", Path: "ray_id", Value: "{{request.ray_id}}"},
	},
}

func serve(status int, ct, enc string, body []byte, rules []config.SanitizerRule, m config.Masking) (*httptest.ResponseRecorder, *Writer) {
	rec := httptest.NewRecorder()
	w := Wrap(rec, rules, m, "ray123")
	w.Header().Set("Content-Type", ct)
	if enc != "" {
		w.Header().Set("Content-Encoding", enc)
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
	w.Finish()
	return rec, w
}

func TestHealthyPassesThrough(t *testing.T) {
	rec, w := serve(200, "application/json", "", []byte(`{"ok":true,"stack_trace":"x"}`), []config.SanitizerRule{rule}, config.Masking{})
	if rec.Body.String() != `{"ok":true,"stack_trace":"x"}` || w.Sanitized {
		t.Fatalf("200 must stream untouched, got %q", rec.Body.String())
	}

	// Unless a rule names 200: then successful answers are cleaned too.
	ok := config.SanitizerRule{MatchStatus: []int{200}, MatchContentType: "application/json", Action: "mutate_json", Operations: []config.Operation{{Op: "delete", Path: "from"}}}
	rec, w = serve(200, "application/json", "", []byte(`{"from":"abc-2","path":"/"}`), []config.SanitizerRule{ok}, config.Masking{})
	if rec.Code != 200 || rec.Body.String() != `{"path":"/"}` || !w.Sanitized {
		t.Fatalf("a rule on 200: %d %q", rec.Code, rec.Body.String())
	}
}

func TestMutateGzippedError(t *testing.T) {
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write([]byte(`{"message":"pq: duplicate key","stack_trace":"at x.go:88","status":500}`))
	zw.Close()

	rec, w := serve(500, "application/json; charset=utf-8", "gzip", gz.Bytes(), []config.SanitizerRule{rule}, config.Masking{})
	body := rec.Body.Bytes()
	if rec.Code != 500 || rec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("status %d, encoding %q", rec.Code, rec.Header().Get("Content-Encoding"))
	}
	if gjson.GetBytes(body, "message").String() != "Layanan sedang dalam pemeliharaan." || gjson.GetBytes(body, "stack_trace").Exists() || gjson.GetBytes(body, "ray_id").String() != "ray123" {
		t.Fatalf("unexpected body %s", body)
	}
	if !strings.Contains(w.Raw, "duplicate key") {
		t.Fatalf("raw body should be kept for forensics, got %q", w.Raw)
	}
}

func TestAllowlistAndMasking(t *testing.T) {
	allow := config.SanitizerRule{MatchStatus: []int{502}, Action: "allowlist", AllowKeys: []string{"status", "error_code", "ray_id"}}
	rec, _ := serve(502, "application/json", "", []byte(`{"status":502,"error_code":"UPSTREAM","pod":"api-3","trace":"x"}`), []config.SanitizerRule{allow}, config.Masking{})
	if got := rec.Body.String(); got != `{"status":502,"error_code":"UPSTREAM","ray_id":"ray123"}` {
		t.Fatalf("allowlist: %s", got)
	}

	keep := config.SanitizerRule{MatchStatus: []int{500}, Action: "mutate_json"}
	m := config.Masking{Enabled: true, MaskCards: true, MaskTokens: true, MaskPII: true}
	rec, _ = serve(500, "application/json", "", []byte(`{"card":"4111 1111 1111 1111","auth":"Bearer abcdefghijklmnop","password":"hunter22","email":"rina@team.example"}`), []config.SanitizerRule{keep}, m)
	got := rec.Body.String()
	for _, leak := range []string{"1111 1111 1111 1111", "abcdefghijklmnop", "hunter22", "rina@team.example"} {
		if strings.Contains(got, leak) {
			t.Fatalf("%q leaked in %s", leak, got)
		}
	}
}

// Regression: the phone pattern once masked digits inside the injected hex ray ID.
func TestMaskingKeepsRayID(t *testing.T) {
	inject := config.SanitizerRule{MatchStatus: []int{500}, Action: "mutate_json", Operations: []config.Operation{{Op: "inject", Path: "ray_id", Value: "{{request.ray_id}}"}}}
	m := config.Masking{Enabled: true, MaskPII: true}
	rec := httptest.NewRecorder()
	w := Wrap(rec, []config.SanitizerRule{inject}, m, "2fe5e1234567890a")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(500)
	_, _ = w.Write([]byte(`{"phone":"+62 812 3456 7890","order":"ord_9a81234567890"}`))
	w.Finish()
	body := rec.Body.Bytes()
	if gjson.GetBytes(body, "ray_id").String() != "2fe5e1234567890a" {
		t.Fatalf("ray id must survive masking: %s", body)
	}
	if strings.Contains(string(body), "3456 7890") {
		t.Fatalf("phone number should be masked: %s", body)
	}
	if gjson.GetBytes(body, "order").String() != "ord_9a81234567890" {
		t.Fatalf("digits inside an ID are not a phone number: %s", body)
	}
}

func TestRewrite(t *testing.T) {
	rw := config.SanitizerRule{MatchStatus: []int{404}, Action: "rewrite"}
	rec, _ := serve(404, "text/html", "", []byte("<pre>stack</pre>"), []config.SanitizerRule{rw}, config.Masking{})
	if !strings.Contains(rec.Body.String(), "ray123") || rec.Code != http.StatusNotFound {
		t.Fatalf("rewrite: %d %s", rec.Code, rec.Body.String())
	}
}
