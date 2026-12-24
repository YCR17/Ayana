package files

import (
	"archive/zip"
	"bytes"
	"io"
	"strings"
	"testing"
)

func zipOf(t *testing.T, files map[string]string) *bytes.Reader {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	for name, body := range files {
		f, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = f.Write([]byte(body))
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return bytes.NewReader(b.Bytes())
}

func read(t *testing.T, s *Store, p string) string {
	t.Helper()
	f, _, err := s.File(p)
	if err != nil {
		t.Fatalf("%s: %v", p, err)
	}
	defer f.Close()
	b, _ := io.ReadAll(f)
	return string(b)
}

func TestStore(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	for _, bad := range []string{"../x", "a/../../x", `a\..\x`, "c:/x", "a./b"} {
		if err := s.Write(bad, strings.NewReader("no")); err == nil {
			t.Errorf("%q was written", bad)
		}
	}
	if err := s.Write("docs/a.txt", strings.NewReader("one")); err != nil {
		t.Fatal(err)
	}
	if err := s.Move("docs/a.txt", "docs/b.txt"); err != nil || read(t, s, "docs/b.txt") != "one" {
		t.Fatalf("move: %v", err)
	}

	// A zip holding one folder is unpacked without it; the contents before are kept.
	first := zipOf(t, map[string]string{"dist/index.html": "v1", "dist/assets/a.js": "js"})
	if err := s.Unzip("web", first, int64(first.Len())); err != nil {
		t.Fatal(err)
	}
	if read(t, s, "web/index.html") != "v1" || read(t, s, "web/assets/a.js") != "js" {
		t.Fatal("unpacked wrong")
	}
	second := zipOf(t, map[string]string{"index.html": "v2"})
	if err := s.Unzip("web", second, int64(second.Len())); err != nil {
		t.Fatal(err)
	}
	vs, _ := s.Versions("web")
	if len(vs) != 1 || read(t, s, "web/index.html") != "v2" {
		t.Fatalf("versions %v", vs)
	}
	if err := s.Restore("web", vs[0]); err != nil || read(t, s, "web/index.html") != "v1" {
		t.Fatalf("restore: %v", err)
	}

	evil := zipOf(t, map[string]string{"../escape": "x"})
	if err := s.Unzip("web", evil, int64(evil.Len())); err == nil {
		t.Fatal("a zip that climbs out was unpacked")
	}
	if read(t, s, "web/index.html") != "v1" {
		t.Fatal("a refused zip changed the folder")
	}
}
