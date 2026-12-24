package router

import (
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strings"

	"ayana/internal/files"
)

/* The static files step: a folder of the file manager, served as a website. */

// SetFiles gives static-files steps the file manager's store. Call it before serving.
func (rt *Router) SetFiles(s *files.Store) { rt.files = s }

// A name with a hash in it (app.3f9a1c2b.js, index-BkQ8x1Zd.css) never changes its contents.
var hashedName = regexp.MustCompile(`[.\-_][A-Za-z0-9_\-]{8,}\.(js|mjs|css|woff2?|png|jpe?g|webp|avif|svg|gif)$`)

func hashed(name string) bool {
	m := hashedName.FindString(name)
	return m != "" && strings.ContainsAny(m, "0123456789")
}

// hidden: dot files (.env, .git) are never served, .well-known is.
func hidden(p string) bool {
	for _, s := range strings.Split(p, "/") {
		if strings.HasPrefix(s, ".") && s != ".well-known" {
			return true
		}
	}
	return false
}

func (rt *Router) static(x *exchange, n *node) bool {
	x.rec.Upstream = "files: " + n.cfg.Folder
	if x.r.Method != http.MethodGet && x.r.Method != http.MethodHead {
		x.w.Header().Set("Allow", "GET, HEAD")
		rt.fail(x, http.StatusMethodNotAllowed, "method_not_allowed")
		return false
	}
	folder, err := files.Clean(n.cfg.Folder)
	if rt.files == nil || err != nil || folder == "" {
		rt.fail(x, http.StatusBadGateway, "no_files")
		return false
	}
	p := path.Clean("/" + x.r.URL.Path)[1:]
	switch {
	case hidden(p):
		rt.missing(x, folder)
	case rt.serveFile(x, folder+"/"+p, http.StatusOK):
	case n.cfg.SPA && path.Ext(p) == "" && rt.serveFile(x, folder+"/index.html", http.StatusOK):
	default:
		rt.missing(x, folder)
	}
	return false
}

// missing answers with the folder's own 404.html when it has one.
func (rt *Router) missing(x *exchange, folder string) {
	if rt.serveFile(x, folder+"/404.html", http.StatusNotFound) {
		return
	}
	rt.fail(x, http.StatusNotFound, "not_found")
}

// serveFile answers with a file, or a folder's index.html. False: there is none.
func (rt *Router) serveFile(x *exchange, p string, status int) bool {
	f, info, err := rt.files.File(p)
	if err != nil {
		return false
	}
	defer f.Close()
	if info.IsDir() {
		idx, ii, err := rt.files.File(p + "/index.html")
		if err != nil {
			return false
		}
		defer idx.Close()
		if ii.IsDir() {
			return false
		}
		// "/docs" must become "/docs/", or the page's relative links point one level up.
		if u := x.r.URL; !strings.HasSuffix(u.Path, "/") && status == http.StatusOK {
			to := path.Base(u.Path) + "/"
			if u.RawQuery != "" {
				to += "?" + u.RawQuery
			}
			x.w.Header().Set("Location", "./"+to)
			x.w.WriteHeader(http.StatusMovedPermanently)
			return true
		}
		send(x, idx, ii, status)
		return true
	}
	send(x, f, info, status)
	return true
}

type seekFile interface {
	Read([]byte) (int, error)
	Seek(int64, int) (int64, error)
}

func send(x *exchange, f seekFile, info fs.FileInfo, status int) {
	h := x.w.Header()
	if hashed(info.Name()) {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache") // ask each time; unchanged files answer 304
	}
	w := x.w
	if status != http.StatusOK {
		w = &asStatus{ResponseWriter: x.w, status: status}
		r := x.r.Clone(x.r.Context())
		r.Header.Del("Range")
		r.Header.Del("If-Modified-Since")
		http.ServeContent(w, r, info.Name(), info.ModTime(), f)
		return
	}
	http.ServeContent(w, x.r, info.Name(), info.ModTime(), f)
}

// asStatus sends a file under another status than 200.
type asStatus struct {
	http.ResponseWriter
	status int
}

func (s *asStatus) WriteHeader(int) { s.ResponseWriter.WriteHeader(s.status) }
