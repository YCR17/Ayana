// Package webui serves the dashboard from inside the binary. The dashboard (apps/dashboard) is
// built to plain files into dist/ (pnpm build), and go:embed puts them in the executable, so
// one file is the whole of Ayana: engine, API and dashboard.
//
// dist/ only holds a .gitkeep in a fresh checkout, so the Go code builds without Node. A binary
// made that way answers every page with a note on how to build the dashboard in.
package webui

import (
	"bytes"
	"embed"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"
)

//go:embed all:dist
var embedded embed.FS

// Handler serves the dashboard: a file when the path names one, and index.html for every other
// path, because the pages (/sites/abc/requests) are drawn by the router in the browser.
func Handler() http.Handler {
	files, err := fs.Sub(embedded, "dist")
	if err != nil {
		return notBuilt()
	}
	return serve(files)
}

// Built reports whether this binary carries a dashboard.
func Built() bool {
	_, err := fs.Stat(embedded, "dist/index.html")
	return err == nil
}

func serve(files fs.FS) http.Handler {
	index, err := fs.ReadFile(files, "index.html")
	if err != nil {
		return notBuilt()
	}
	started := time.Now()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if name == "" {
			name = "index.html"
		}
		if st, err := fs.Stat(files, name); err == nil && !st.IsDir() {
			f, err := files.Open(name)
			if err == nil {
				defer f.Close()
				if rs, ok := f.(readSeeker); ok {
					// Built file names carry a hash of their content: they never change.
					if strings.HasPrefix(name, "assets/") {
						w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
					} else if name != "index.html" {
						w.Header().Set("Cache-Control", "public, max-age=3600")
					} else {
						w.Header().Set("Cache-Control", "no-cache")
					}
					http.ServeContent(w, r, name, started, rs)
					return
				}
			}
		}
		// A missing file with an extension is a missing file (a stale script, a favicon); any
		// other path is a page.
		if path.Ext(name) != "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeContent(w, r, "index.html", started, bytes.NewReader(index))
	})
}

type readSeeker interface {
	Read(p []byte) (int, error)
	Seek(offset int64, whence int) (int64, error)
}

// notBuilt answers when the binary has no dashboard in it.
func notBuilt() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("This Ayana was built without its dashboard.\n\nThe API works (/v1). To add the dashboard, run `pnpm install && pnpm build` and build Ayana again.\n"))
	})
}
