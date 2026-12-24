package router

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ayana/pkg/config"
)

/* Steps that let a request through only when it carries a valid signature. */

// signedBodyLimit is the biggest webhook call whose signature is checked.
const signedBodyLimit = 1 << 20

// signedStep lets through links made with the step's key that have not run out.
func (rt *Router) signedStep(x *exchange, n *node, retryable bool) bool {
	q := x.r.URL.Query()
	exp, err := strconv.ParseInt(q.Get("expires"), 10, 64)
	want := config.LinkSignature(n.cfg.Secret, x.r.URL.Path, exp)
	switch {
	case err != nil || n.cfg.Secret == "" || !hmac.Equal([]byte(want), []byte(q.Get("sig"))):
		return rt.refuse(x, "signature", "bad_link")
	case time.Now().Unix() > exp:
		return rt.refuse(x, "signature", "link_expired")
	}
	return rt.next(x, n, retryable)
}

// refuse ends a request with a 403 that says why.
func (rt *Router) refuse(x *exchange, blocked, code string) bool {
	x.rec.Blocked = blocked
	writeJSON(x.w, http.StatusForbidden, map[string]string{"error": code, "ray_id": x.rec.RayID})
	return false
}

// webhookStep checks that the call was signed by the sender, over the body as it arrived.
func (rt *Router) webhookStep(x *exchange, n *node, retryable bool) bool {
	body := x.body
	if body == nil && x.r.Body != nil && x.r.Body != http.NoBody {
		// Too big or of unknown size, so not kept yet: keep it now, the service gets the same bytes.
		b, err := io.ReadAll(io.LimitReader(x.r.Body, signedBodyLimit+1))
		if err != nil || len(b) > signedBodyLimit {
			return rt.refuse(x, "signature", "body_too_large_to_check")
		}
		x.r.Body.Close()
		x.body, body = b, b
		r := x.r.Clone(x.r.Context())
		r.Body, r.ContentLength = io.NopCloser(bytes.NewReader(b)), int64(len(b))
		x.r = r
	}
	if !webhookSigned(n.cfg, x.r.Header, body, time.Now()) {
		return rt.refuse(x, "signature", "bad_signature")
	}
	return rt.next(x, n, retryable)
}

func webhookSigned(c config.Node, h http.Header, body []byte, now time.Time) bool {
	if c.Secret == "" {
		return false
	}
	mac := func(parts ...[]byte) []byte {
		m := hmac.New(sha256.New, []byte(c.Secret))
		for _, p := range parts {
			m.Write(p)
		}
		return m.Sum(nil)
	}
	switch c.Scheme {
	case "github":
		got, ok := strings.CutPrefix(h.Get("X-Hub-Signature-256"), "sha256=")
		return ok && sameDigest(got, mac(body))
	case "stripe":
		// "t=<unix>,v1=<hex>[,v1=…]", signed over "<t>.<body>", good for five minutes.
		var t string
		var sigs []string
		for _, part := range strings.Split(h.Get("Stripe-Signature"), ",") {
			k, v, _ := strings.Cut(strings.TrimSpace(part), "=")
			switch k {
			case "t":
				t = v
			case "v1":
				sigs = append(sigs, v)
			}
		}
		at, err := strconv.ParseInt(t, 10, 64)
		if err != nil || now.Sub(time.Unix(at, 0)).Abs() > 5*time.Minute {
			return false
		}
		want := mac([]byte(t+"."), body)
		for _, s := range sigs {
			if sameDigest(s, want) {
				return true
			}
		}
		return false
	case "midtrans":
		// The signature is in the body: SHA-512 of order_id, status_code, gross_amount and the server key.
		var m struct {
			Order  string `json:"order_id"`
			Status string `json:"status_code"`
			Amount string `json:"gross_amount"`
			Sig    string `json:"signature_key"`
		}
		if json.Unmarshal(body, &m) != nil || m.Order == "" {
			return false
		}
		want := sha512.Sum512([]byte(m.Order + m.Status + m.Amount + c.Secret))
		return subtle.ConstantTimeCompare([]byte(hex.EncodeToString(want[:])), []byte(strings.ToLower(m.Sig))) == 1
	}
	// HMAC-SHA256 of the body in a header of the sender's choosing, hex or base64.
	got := strings.TrimPrefix(strings.TrimSpace(h.Get(c.SigHeader)), "sha256=")
	return got != "" && sameDigest(got, mac(body))
}

// sameDigest compares a digest written in hex or base64 with the expected bytes.
func sameDigest(got string, want []byte) bool {
	if b, err := hex.DecodeString(got); err == nil && hmac.Equal(b, want) {
		return true
	}
	b, err := base64.StdEncoding.DecodeString(got)
	return err == nil && hmac.Equal(b, want)
}
