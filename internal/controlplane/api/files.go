package api

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path"

	"ayana/internal/files"
)

/* ---------------- the file manager ---------------- */

func (s *Server) fileRoutes(m *http.ServeMux) {
	handle := func(pattern string, h http.HandlerFunc) {
		m.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if s.Files == nil {
				reply(w, http.StatusNotFound, apiError{Error: "File storage is not available"})
				return
			}
			h(w, r)
		})
	}
	handle("GET /v1/files", s.listFiles)
	handle("GET /v1/files/content", s.readFile)
	handle("PUT /v1/files/content", s.writeFile)
	handle("POST /v1/files/folder", s.makeFolder)
	handle("POST /v1/files/move", s.moveFile)
	handle("DELETE /v1/files", s.deleteFile)
	handle("POST /v1/files/unzip", s.unzipInto)
	handle("GET /v1/files/versions", s.fileVersions)
	handle("POST /v1/files/restore", s.restoreVersion)
}

func (s *Server) fileFail(w http.ResponseWriter, err error) {
	var tooBig *http.MaxBytesError
	switch {
	case errors.Is(err, files.ErrNotFound):
		reply(w, http.StatusNotFound, apiError{Error: "No such file or folder"})
	case errors.Is(err, files.ErrExists):
		reply(w, http.StatusConflict, apiError{Error: "Something with that name is already there"})
	case errors.Is(err, files.ErrTooBig), errors.As(err, &tooBig):
		reply(w, http.StatusRequestEntityTooLarge, apiError{Error: "Too big: a file or zip can be up to 200 MB, unpacked 500 MB"})
	default:
		reply(w, http.StatusUnprocessableEntity, apiError{Error: err.Error()})
	}
}

// done answers a change, and writes down who made it.
func (s *Server) filesDone(w http.ResponseWriter, r *http.Request, err error, what string, args ...any) {
	if err != nil {
		s.fileFail(w, err)
		return
	}
	s.Log.Info("files: "+what, append(args, "by", author(r))...)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) listFiles(w http.ResponseWriter, r *http.Request) {
	es, err := s.Files.List(r.URL.Query().Get("path"))
	if err != nil {
		s.fileFail(w, err)
		return
	}
	reply(w, http.StatusOK, es)
}

// readFile hands a file over as a download: never as a page of the dashboard's own, whatever
// is in it.
func (s *Server) readFile(w http.ResponseWriter, r *http.Request) {
	f, info, err := s.Files.File(r.URL.Query().Get("path"))
	if err != nil {
		s.fileFail(w, err)
		return
	}
	defer f.Close()
	if info.IsDir() {
		s.fileFail(w, files.ErrNotFound)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(info.Name())}))
	h.Set("Cache-Control", "no-store")
	_, _ = io.Copy(w, f)
}

func (s *Server) writeFile(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	err := s.Files.Write(p, http.MaxBytesReader(w, r.Body, files.MaxUpload))
	s.filesDone(w, r, err, "saved", "path", p)
}

func (s *Server) makeFolder(w http.ResponseWriter, r *http.Request) {
	var in struct{ Path string }
	if !decode(w, r, &in) {
		return
	}
	s.filesDone(w, r, s.Files.Mkdir(in.Path), "folder made", "path", in.Path)
}

func (s *Server) moveFile(w http.ResponseWriter, r *http.Request) {
	var in struct{ From, To string }
	if !decode(w, r, &in) {
		return
	}
	s.filesDone(w, r, s.Files.Move(in.From, in.To), "moved", "from", in.From, "to", in.To)
}

func (s *Server) deleteFile(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	s.filesDone(w, r, s.Files.Delete(p), "deleted", "path", p)
}

// unzipInto makes the zip in the body the contents of a folder: POST /v1/files/unzip?folder=web
func (s *Server) unzipInto(w http.ResponseWriter, r *http.Request) {
	tmp, err := os.CreateTemp("", "ayana-upload-*.zip")
	if err != nil {
		s.fail(w, err)
		return
	}
	defer func() {
		tmp.Close()
		_ = os.Remove(tmp.Name())
	}()
	size, err := io.Copy(tmp, http.MaxBytesReader(w, r.Body, files.MaxUpload))
	if err != nil {
		s.fileFail(w, err)
		return
	}
	folder := r.URL.Query().Get("folder")
	s.filesDone(w, r, s.Files.Unzip(folder, tmp, size), "unzipped", "folder", folder)
}

func (s *Server) fileVersions(w http.ResponseWriter, r *http.Request) {
	vs, err := s.Files.Versions(r.URL.Query().Get("folder"))
	if err != nil {
		s.fileFail(w, err)
		return
	}
	reply(w, http.StatusOK, vs)
}

func (s *Server) restoreVersion(w http.ResponseWriter, r *http.Request) {
	var in struct{ Folder, Version string }
	if !decode(w, r, &in) {
		return
	}
	s.filesDone(w, r, s.Files.Restore(in.Folder, in.Version), "restored", "folder", in.Folder, "version", in.Version)
}
