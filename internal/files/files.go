// Package files is the file manager's store: folders of files kept by Ayana, which a
// static-files step serves. Everything lives under one directory and nothing reaches outside it.
package files

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// MaxUpload is the biggest single file, or zip, that can be sent.
	MaxUpload = 200 << 20
	// What one zip may unpack to.
	maxUnzipped = 500 << 20
	maxEntries  = 20000
	// Earlier contents kept per folder.
	keepVersions = 5
)

var (
	ErrBadPath  = errors.New("that is not a usable file name")
	ErrTooBig   = errors.New("too big")
	ErrNotFound = errors.New("no such file or folder")
	ErrExists   = errors.New("something with that name is already there")
)

type Store struct {
	root    *os.Root
	dir     string // the files
	history string // earlier contents of folders, outside the files
	mu      sync.Mutex
}

// Entry is one file or folder in a listing.
type Entry struct {
	Name     string    `json:"name"`
	Dir      bool      `json:"dir"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// Open makes (or opens) the store under dataDir.
func Open(dataDir string) (*Store, error) {
	s := &Store{dir: filepath.Join(dataDir, "files"), history: filepath.Join(dataDir, "files-history")}
	for _, d := range []string{s.dir, s.history} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			return nil, err
		}
	}
	root, err := os.OpenRoot(s.dir)
	if err != nil {
		return nil, err
	}
	s.root = root
	return s, nil
}

func (s *Store) Close() error { return s.root.Close() }

// Clean turns "a//b/", "/a/b" into "a/b"; "" is the top. Names that climb out, or that one of
// the systems Ayana runs on can't hold, are refused.
func Clean(p string) (string, error) {
	p = strings.Trim(p, "/")
	if p == "" {
		return "", nil
	}
	parts := strings.Split(p, "/")
	out := parts[:0]
	for _, n := range parts {
		if n == "" {
			continue
		}
		if n == "." || n == ".." || len(n) > 200 || strings.ContainsAny(n, "\\:*?\"<>|\x00") || strings.HasSuffix(n, ".") || strings.HasSuffix(n, " ") {
			return "", ErrBadPath
		}
		out = append(out, n)
	}
	return strings.Join(out, "/"), nil
}

func (s *Store) clean(p string) (string, error) {
	c, err := Clean(p)
	if c == "" && err == nil {
		return ".", nil
	}
	return c, err
}

func wrap(err error) error {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return ErrNotFound
	case errors.Is(err, fs.ErrExist):
		return ErrExists
	}
	return err
}

// List returns a folder's contents, folders first, each group by name.
func (s *Store) List(p string) ([]Entry, error) {
	p, err := s.clean(p)
	if err != nil {
		return nil, err
	}
	es, err := fs.ReadDir(s.root.FS(), p)
	if err != nil {
		return nil, wrap(err)
	}
	out := make([]Entry, 0, len(es))
	for _, e := range es {
		info, err := e.Info()
		if err != nil {
			continue
		}
		n := Entry{Name: e.Name(), Dir: e.IsDir(), Modified: info.ModTime()}
		if !n.Dir {
			n.Size = info.Size()
		}
		out = append(out, n)
	}
	slices.SortStableFunc(out, func(a, b Entry) int {
		if a.Dir != b.Dir {
			if a.Dir {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

// File opens a file (or a folder, to stat it). The caller closes it.
func (s *Store) File(p string) (*os.File, fs.FileInfo, error) {
	p, err := s.clean(p)
	if err != nil {
		return nil, nil, err
	}
	f, err := s.root.Open(p)
	if err != nil {
		return nil, nil, wrap(err)
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, info, nil
}

// Write stores a file whole, making its folders. A failed or too big upload changes nothing.
func (s *Store) Write(p string, r io.Reader) error {
	p, err := Clean(p)
	if err != nil {
		return err
	}
	if p == "" {
		return ErrBadPath
	}
	if d := path.Dir(p); d != "." {
		if err := s.root.MkdirAll(d, 0o750); err != nil {
			return wrap(err)
		}
	}
	if info, err := s.root.Stat(p); err == nil && info.IsDir() {
		return ErrExists
	}
	tmp := p + ".part-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	f, err := s.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return wrap(err)
	}
	n, err := io.Copy(f, io.LimitReader(r, MaxUpload+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > MaxUpload {
		err = ErrTooBig
	}
	if err == nil {
		err = s.root.Rename(tmp, p)
	}
	if err != nil {
		_ = s.root.Remove(tmp)
	}
	return wrap(err)
}

func (s *Store) Mkdir(p string) error {
	p, err := Clean(p)
	if err != nil || p == "" {
		return ErrBadPath
	}
	if _, err := s.root.Stat(p); err == nil {
		return ErrExists
	}
	return wrap(s.root.MkdirAll(p, 0o750))
}

// Move renames or moves a file or folder; nothing is written over.
func (s *Store) Move(from, to string) error {
	from, err1 := Clean(from)
	to, err2 := Clean(to)
	if err1 != nil || err2 != nil || from == "" || to == "" || to == from || strings.HasPrefix(to, from+"/") {
		return ErrBadPath
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.root.Stat(to); err == nil {
		return ErrExists
	}
	return wrap(s.root.Rename(from, to))
}

func (s *Store) Delete(p string) error {
	p, err := Clean(p)
	if err != nil || p == "" {
		return ErrBadPath
	}
	if _, err := s.root.Stat(p); err != nil {
		return wrap(err)
	}
	return wrap(s.root.RemoveAll(p))
}

/* ---------------- a zip as a folder's contents, and the ones before ---------------- */

// folderName checks a name for a top-level folder, the only kind a zip fills.
func folderName(name string) (string, error) {
	c, err := Clean(name)
	if err != nil || c == "" || strings.Contains(c, "/") || strings.HasPrefix(c, ".") {
		return "", ErrBadPath
	}
	return c, nil
}

// Unzip makes a zip the contents of a top-level folder. What was there is kept as an earlier
// version. A zip that holds one folder and nothing else is unpacked without that folder.
func (s *Store) Unzip(name string, z io.ReaderAt, size int64) error {
	name, err := folderName(name)
	if err != nil {
		return err
	}
	r, err := zip.NewReader(z, size)
	if err != nil {
		return fmt.Errorf("that is not a zip file: %w", err)
	}
	if len(r.File) > maxEntries {
		return ErrTooBig
	}
	type item struct {
		path string
		f    *zip.File
	}
	var items []item
	var total uint64
	tops := map[string]bool{}
	flat := false
	for _, f := range r.File {
		// Zips made on Windows may use backslashes.
		p := strings.ReplaceAll(f.Name, "\\", "/")
		if strings.HasPrefix(p, "__MACOSX/") || path.Base(p) == ".DS_Store" || strings.HasSuffix(p, "/") || f.Mode()&fs.ModeSymlink != 0 {
			continue
		}
		c, err := Clean(p)
		if err != nil || c == "" {
			return fmt.Errorf("%w: %q in the zip", ErrBadPath, f.Name)
		}
		total += f.UncompressedSize64
		if total > maxUnzipped {
			return ErrTooBig
		}
		top, _, deeper := strings.Cut(c, "/")
		tops[top], flat = true, flat || !deeper
		items = append(items, item{c, f})
	}
	if len(items) == 0 {
		return errors.New("the zip has no files")
	}
	strip := ""
	if len(tops) == 1 && !flat {
		for t := range tops {
			strip = t + "/"
		}
	}

	tmp := ".unzip-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	defer s.root.RemoveAll(tmp)
	var written int64
	for _, it := range items {
		dst := tmp + "/" + strings.TrimPrefix(it.path, strip)
		if err := s.root.MkdirAll(path.Dir(dst), 0o750); err != nil {
			return wrap(err)
		}
		in, err := it.f.Open()
		if err != nil {
			return err
		}
		out, err := s.root.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o640)
		if err != nil {
			in.Close()
			return wrap(err)
		}
		// The sizes a zip declares can lie: count what really comes out.
		n, err := io.Copy(out, io.LimitReader(in, maxUnzipped-written+1))
		in.Close()
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if written += n; err == nil && written > maxUnzipped {
			err = ErrTooBig
		}
		if err != nil {
			return err
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.shelve(name); err != nil {
		return err
	}
	return wrap(s.root.Rename(tmp, name))
}

// shelve moves a folder's present contents into its history. Callers hold s.mu.
func (s *Store) shelve(name string) error {
	cur := filepath.Join(s.dir, name)
	if _, err := os.Stat(cur); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	h := filepath.Join(s.history, name)
	if err := os.MkdirAll(h, 0o750); err != nil {
		return err
	}
	if err := os.Rename(cur, filepath.Join(h, strconv.FormatInt(time.Now().UnixMilli(), 10))); err != nil {
		return err
	}
	for vs := s.versions(name); len(vs) > keepVersions; vs = vs[:len(vs)-1] {
		_ = os.RemoveAll(filepath.Join(h, vs[len(vs)-1]))
	}
	return nil
}

func (s *Store) versions(name string) []string {
	es, _ := os.ReadDir(filepath.Join(s.history, name))
	out := []string{}
	for _, e := range es {
		if _, err := strconv.ParseInt(e.Name(), 10, 64); err == nil && e.IsDir() {
			out = append(out, e.Name())
		}
	}
	slices.Sort(out)
	slices.Reverse(out) // newest first
	return out
}

// Versions lists a folder's earlier contents, newest first, each named by when it was replaced
// (Unix milliseconds).
func (s *Store) Versions(name string) ([]string, error) {
	name, err := folderName(name)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.versions(name), nil
}

// Restore brings an earlier version back; what is there now becomes a version in its turn.
func (s *Store) Restore(name, version string) error {
	name, err := folderName(name)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !slices.Contains(s.versions(name), version) {
		return ErrNotFound
	}
	held := filepath.Join(s.history, name, ".restoring")
	if err := os.Rename(filepath.Join(s.history, name, version), held); err != nil {
		return err
	}
	if err := s.shelve(name); err != nil {
		return err
	}
	return os.Rename(held, filepath.Join(s.dir, name))
}
