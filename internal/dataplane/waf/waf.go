package waf

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	coreruleset "github.com/corazawaf/coraza-coreruleset/v4"
	"github.com/corazawaf/coraza/v3"
	"github.com/corazawaf/coraza/v3/types"

	"ayana/pkg/config"
)

// Match is one attack rule that fired, with what it saw, for the rule debugger.
type Match struct {
	RuleID   int    `json:"rule_id"`
	Message  string `json:"rule_msg"`
	Category string `json:"category"` // SQLi | XSS | RCE | LFI | Protocol
	Severity int    `json:"severity"` // 0 emergency … 7 debug
	Variable string `json:"variable"` // ARGS:id, REQUEST_HEADERS:User-Agent, …
	Payload  string `json:"payload"`  // the value the rule looked at
	Start    int    `json:"start"`    // the part of Payload that matched
	End      int    `json:"end"`
}

// Result is what the firewall decided about one request.
type Result struct {
	Blocked bool
	Status  int
	Matches []Match // strongest first
}

// Engine keeps compiled WAFs by setting.
type Engine struct {
	mu    sync.Mutex
	byKey map[string]coraza.WAF
}

func NewEngine() *Engine { return &Engine{byKey: map[string]coraza.WAF{}} }

// Key identifies a firewall setting; equal settings share one compiled WAF.
func Key(c config.WAF) string {
	ex := append([]config.WAFExclusion{}, c.Exclusions...)
	sort.Slice(ex, func(i, j int) bool { return ex[i].RuleID+ex[i].Path < ex[j].RuleID+ex[j].Path })
	b, _ := json.Marshal(struct {
		M string
		P int
		T int
		E []config.WAFExclusion
	}{c.Mode, c.Paranoia, c.AnomalyThreshold, ex})
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:8])
}

// For returns the WAF for a setting, building it the first time.
func (e *Engine) For(c config.WAF) (coraza.WAF, error) {
	k := Key(c)
	e.mu.Lock()
	defer e.mu.Unlock()
	if w, ok := e.byKey[k]; ok {
		return w, nil
	}
	w, err := build(c)
	if err != nil {
		return nil, err
	}
	e.byKey[k] = w
	return w, nil
}

// Keep drops every compiled WAF whose key is not in keep, so old settings free their memory.
func (e *Engine) Keep(keep map[string]bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for k := range e.byKey {
		if !keep[k] {
			delete(e.byKey, k)
		}
	}
}

// Size is how many compiled WAFs are held.
func (e *Engine) Size() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.byKey)
}

var pathRe = regexp.MustCompile(`^/[^\s"']*$`)

// Directives is the SecLang for a setting. Exported for tests and for "show me the rules".
func Directives(c config.WAF) (string, error) {
	engine := "DetectionOnly"
	if c.Mode == "prevention" {
		engine = "On"
	}
	pl := c.Paranoia
	if pl < 1 || pl > 4 {
		pl = 1
	}
	th := c.AnomalyThreshold
	if th <= 0 {
		th = 5
	}
	var b strings.Builder
	b.WriteString("Include @coraza.conf-recommended\n")
	fmt.Fprintf(&b, "SecRuleEngine %s\n", engine)
	// Only requests are inspected; responses go through the error cleaner instead.
	b.WriteString("SecResponseBodyAccess Off\nSecAuditEngine Off\n")
	b.WriteString("Include @crs-setup.conf.example\n")
	fmt.Fprintf(&b, `SecAction "id:900000,phase:1,pass,t:none,nolog,setvar:tx.blocking_paranoia_level=%d"`+"\n", pl)
	fmt.Fprintf(&b, `SecAction "id:900110,phase:1,pass,t:none,nolog,setvar:tx.inbound_anomaly_score_threshold=%d,setvar:tx.outbound_anomaly_score_threshold=4"`+"\n", th)
	// "Allow for this endpoint only": switch one rule off below one path, before the CRS runs.
	for i, x := range c.Exclusions {
		id, err := strconv.Atoi(strings.TrimSpace(x.RuleID))
		if err != nil || id <= 0 {
			return "", fmt.Errorf("exclusion %d: rule id %q is not a number", i, x.RuleID)
		}
		if !pathRe.MatchString(x.Path) {
			return "", fmt.Errorf("exclusion %d: path %q must start with / and have no spaces or quotes", i, x.Path)
		}
		fmt.Fprintf(&b, `SecRule REQUEST_FILENAME "@beginsWith %s" "id:%d,phase:1,pass,t:none,nolog,ctl:ruleRemoveById=%d"`+"\n", x.Path, 10000+i, id)
	}
	b.WriteString("Include @owasp_crs/*.conf\n")
	return b.String(), nil
}

func build(c config.WAF) (coraza.WAF, error) {
	d, err := Directives(c)
	if err != nil {
		return nil, err
	}
	return coraza.NewWAF(coraza.NewWAFConfig().WithRootFS(coreruleset.FS).WithDirectives(d))
}

// Inspect runs the request phases (connection, URI, headers, body) for one request. The body
// is put back so the router can still read and forward it. clientIP is the real visitor,
// already resolved from a trusted tunnel.
func Inspect(w coraza.WAF, r *http.Request, clientIP, ray string) (Result, error) {
	tx := w.NewTransactionWithID(ray)
	defer func() {
		tx.ProcessLogging()
		_ = tx.Close()
	}()
	if tx.IsRuleEngineOff() {
		return Result{}, nil
	}
	it, err := process(tx, r, clientIP)
	res := Result{Matches: matches(tx.MatchedRules())}
	if err != nil {
		return res, err
	}
	if it != nil && it.Action == "deny" {
		res.Blocked = true
		res.Status = it.Status
		if res.Status == 0 {
			res.Status = http.StatusForbidden
		}
	}
	return res, nil
}

func process(tx types.Transaction, r *http.Request, clientIP string) (*types.Interruption, error) {
	port := 0
	if i := strings.LastIndexByte(r.RemoteAddr, ':'); i != -1 {
		port, _ = strconv.Atoi(r.RemoteAddr[i+1:])
	}
	tx.ProcessConnection(clientIP, port, "", 0)
	tx.ProcessURI(r.URL.String(), r.Method, r.Proto)
	for k, vs := range r.Header {
		for _, v := range vs {
			tx.AddRequestHeader(k, v)
		}
	}
	if r.Host != "" {
		tx.AddRequestHeader("Host", r.Host)
		tx.SetServerName(r.Host)
	}
	for _, te := range r.TransferEncoding {
		tx.AddRequestHeader("Transfer-Encoding", te)
	}
	if it := tx.ProcessRequestHeaders(); it != nil {
		return it, nil
	}
	if tx.IsRequestBodyAccessible() && r.Body != nil && r.Body != http.NoBody {
		// Keep our own copy: the transaction frees its buffer when it closes, and the router
		// still has to forward the body. Bytes past the limit stream on uninspected.
		head, err := io.ReadAll(io.LimitReader(r.Body, MaxInspectedBody))
		if err != nil {
			return nil, fmt.Errorf("read body: %w", err)
		}
		r.Body = readCloser{io.MultiReader(bytes.NewReader(head), r.Body), r.Body}
		it, _, err := tx.WriteRequestBody(head)
		if err != nil {
			return nil, fmt.Errorf("body: %w", err)
		}
		if it != nil {
			return it, nil
		}
	}
	return tx.ProcessRequestBody()
}

// MaxInspectedBody is how much of a request body the firewall reads.
const MaxInspectedBody = 1 << 20

type readCloser struct {
	io.Reader
	io.Closer
}

var foundRe = regexp.MustCompile(`Matched Data: (.*?) found within `)

func category(tags []string, id int) string {
	for _, t := range tags {
		switch {
		case t == "attack-sqli":
			return "SQLi"
		case t == "attack-xss":
			return "XSS"
		case t == "attack-lfi" || t == "attack-rfi":
			return "LFI"
		case t == "attack-rce" || t == "attack-injection-php" || t == "language-php" || t == "language-java" || t == "attack-injection-generic":
			return "RCE"
		}
	}
	switch {
	case id >= 942000 && id < 943000:
		return "SQLi"
	case id >= 941000 && id < 942000:
		return "XSS"
	case id >= 930000 && id < 932000:
		return "LFI"
	case id >= 932000 && id < 935000 || id >= 944000 && id < 945000:
		return "RCE"
	}
	return "Protocol"
}

// matches keeps the attack rules (911–948) and drops the CRS's own bookkeeping.
func matches(all []types.MatchedRule) []Match {
	var out []Match
	for _, m := range all {
		id := m.Rule().ID()
		if id < 911000 || id >= 949000 || m.Message() == "" {
			continue
		}
		x := Match{RuleID: id, Message: m.Message(), Category: category(m.Rule().Tags(), id), Severity: int(m.Rule().Severity())}
		if mds := m.MatchedDatas(); len(mds) > 0 {
			md := mds[0]
			x.Variable = md.Variable().Name()
			if md.Key() != "" {
				x.Variable += ":" + md.Key()
			}
			x.Payload = md.Value()
			found := ""
			if f := foundRe.FindStringSubmatch(md.Data()); f != nil {
				found = f[1]
			} else if f := foundRe.FindStringSubmatch(m.Data()); f != nil {
				found = f[1]
			}
			x.Start, x.End = locate(x.Payload, found)
			if len(x.Payload) > 512 {
				x.Payload = x.Payload[:512]
				x.Start, x.End = min(x.Start, 512), min(x.End, 512)
			}
		}
		out = append(out, x)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Severity < out[j].Severity })
	return out
}

// locate finds the matched part inside the payload, ignoring case; the whole payload if the
// rule matched a fingerprint (libinjection) rather than a substring.
func locate(payload, found string) (int, int) {
	if found != "" {
		if i := strings.Index(strings.ToLower(payload), strings.ToLower(found)); i >= 0 {
			return i, i + len(found)
		}
	}
	return 0, len(payload)
}
