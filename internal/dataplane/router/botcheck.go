package router

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

/* A light browser check: a visitor that looks like a script gets a page whose JavaScript does a
moment of work and sets a cookie. Nothing is stored: the cookie carries its own proof, signed for
one address and browser, and runs out. */

const (
	botCookie = "ayana_pass"
	botPass   = 12 * time.Hour
)

var (
	botAgents = regexp.MustCompile(`(?i)curl|wget|python|go-http|java/|libwww|scrapy|httpclient|okhttp|axios|node-fetch|headless|phantom|selenium|puppeteer|playwright|bot|spider|crawl|scan`)
	// By name only: anyone can claim to be one of these.
	crawlers = regexp.MustCompile(`(?i)googlebot|google-inspectiontool|bingbot|duckduckbot|applebot|yandexbot|baiduspider|facebookexternalhit|twitterbot|whatsapp|telegrambot|linkedinbot|slackbot|discordbot`)
)

func looksAutomated(r *http.Request) bool {
	ua := r.UserAgent()
	return ua == "" || botAgents.MatchString(ua) || r.Header.Get("Accept-Language") == ""
}

func (rt *Router) botSeed(x *exchange, expires string) string {
	m := hmac.New(sha256.New, rt.stickyKey)
	m.Write([]byte("bot|" + x.origin.ClientIP + "|" + x.r.UserAgent() + "|" + expires))
	return expires + "." + hex.EncodeToString(m.Sum(nil)[:16])
}

// solved reports whether "seed:n" is a pass of ours that has not run out, with its work done.
func (rt *Router) solved(x *exchange, v string) bool {
	seed, n, ok := strings.Cut(v, ":")
	if !ok || len(n) > 10 {
		return false
	}
	expires, _, _ := strings.Cut(seed, ".")
	at, err := strconv.ParseInt(expires, 10, 64)
	if err != nil || time.Now().Unix() > at || !hmac.Equal([]byte(seed), []byte(rt.botSeed(x, expires))) {
		return false
	}
	sum := sha256.Sum256([]byte(v))
	return sum[0] == 0 && sum[1] == 0 // 16 bits: well under a second in a browser
}

func (rt *Router) botStep(x *exchange, n *node, retryable bool) bool {
	ua := x.r.UserAgent()
	if (n.cfg.AllowCrawlers && crawlers.MatchString(ua)) || (!n.cfg.ChallengeAll && !looksAutomated(x.r)) {
		return rt.next(x, n, retryable)
	}
	for _, c := range x.r.CookiesNamed(botCookie) {
		if rt.solved(x, c.Value) {
			return rt.next(x, n, retryable)
		}
	}
	x.rec.Blocked = "bot"
	if x.r.Method != http.MethodGet && x.r.Method != http.MethodHead {
		writeJSON(x.w, http.StatusForbidden, map[string]string{"error": "browser_check_required", "ray_id": x.rec.RayID})
		return false
	}
	h := x.w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	x.w.WriteHeader(http.StatusForbidden)
	seed := rt.botSeed(x, strconv.FormatInt(time.Now().Add(botPass).Unix(), 10))
	_, _ = io.WriteString(x.w, strings.ReplaceAll(botPage, "SEED", seed))
	return false
}

// The page carries its own SHA-256: crypto.subtle is missing on plain http. The input always
// fits one 64-byte block.
const botPage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Checking your browser</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;color-scheme:light dark;text-align:center;padding:24px}p{opacity:.65;margin:.4em 0}</style>
<main><h1 style="font-size:19px;font-weight:600;margin:0">Checking your browser</h1><p id="s">This takes a moment.</p><noscript><p>Turn on JavaScript to continue.</p></noscript></main>
<script>
(function(){
var K=[],H=[],n=2,c=0;
while(c<64){for(var p=1,d=2;d*d<=n;d++)if(n%d==0){p=0;break}if(p){if(c<8)H[c]=Math.pow(n,.5)%1*4294967296|0;K[c]=Math.pow(n,1/3)%1*4294967296|0;c++}n++}
function r(x,k){return x>>>k|x<<32-k}
function first(s){
var w=[],l=s.length,i;for(i=0;i<16;i++)w[i]=0;
for(i=0;i<l;i++)w[i>>2]|=s.charCodeAt(i)<<24-8*(i%4);
w[l>>2]|=128<<24-8*(l%4);w[15]=l*8;
var a=H[0],b=H[1],C=H[2],D=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
for(i=0;i<64;i++){
if(i>15){var x=w[i-15],y=w[i-2];w[i]=w[i-16]+(r(x,7)^r(x,18)^x>>>3)+w[i-7]+(r(y,17)^r(y,19)^y>>>10)|0}
var t=h+(r(e,6)^r(e,11)^r(e,25))+(e&f^~e&g)+K[i]+w[i]|0,u=(r(a,2)^r(a,13)^r(a,22))+(a&b^a&C^b&C)|0;
h=g;g=f;f=e;e=D+t|0;D=C;C=b;b=a;a=t+u|0}
return H[0]+a|0}
var seed="SEED",i=0,say=document.getElementById("s");
function work(){
for(var end=i+4000;i<end;i++)if(first(seed+":"+i)>>>16==0){
var v="ayana_pass="+seed+":"+i;
document.cookie=v+"; Path=/; Max-Age=43200; SameSite=Lax";
if(document.cookie.indexOf(v)<0){say.textContent="Allow cookies, then reload this page.";return}
location.reload();return}
setTimeout(work,0)}
work()})();
</script></html>`
