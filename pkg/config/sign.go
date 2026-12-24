package config

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"time"
)

// LinkSignature is what a signed-links step expects in ?sig= for a path that stops working at
// expires (Unix seconds): HMAC-SHA256 of "<path>\n<expires>" with the step's key, in hex.
// The path is the decoded one, without the query.
func LinkSignature(secret, path string, expires int64) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(path + "\n" + strconv.FormatInt(expires, 10)))
	return hex.EncodeToString(m.Sum(nil))
}

// SignedQuery is the query to put on a link to path so that it works for d.
func SignedQuery(secret, path string, d time.Duration) string {
	exp := time.Now().Add(d).Unix()
	return "expires=" + strconv.FormatInt(exp, 10) + "&sig=" + LinkSignature(secret, path, exp)
}
