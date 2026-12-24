package router

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/gen2brain/webp"

	"ayana/pkg/config"
)

func TestImages(t *testing.T) {
	pic := image.NewNRGBA(image.Rect(0, 0, 800, 400))
	for y := range 400 {
		for x := range 800 {
			pic.Set(x, y, color.NRGBA{uint8(x), uint8(y), uint8(x + y), 255})
		}
	}
	var src bytes.Buffer
	if err := jpeg.Encode(&src, pic, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	rt := one(t, config.Node{Kind: config.NodeImages, WebP: true, MaxWidth: 640}, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/a.txt" {
			_, _ = w.Write([]byte("text"))
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Content-Length", strconv.Itoa(src.Len()))
		w.Header().Set("ETag", `"v1"`)
		_, _ = w.Write(src.Bytes())
	})
	get := func(path, accept string) *httptest.ResponseRecorder {
		return from(rt, "192.0.2.1", path, "Accept", accept)
	}

	rec := get("/a.jpg?w=300", "image/webp,*/*")
	got, err := webp.Decode(bytes.NewReader(rec.Body.Bytes()))
	if err != nil || rec.Header().Get("Content-Type") != "image/webp" || got.Bounds().Dx() != 320 || got.Bounds().Dy() != 160 {
		t.Fatalf("webp, at the next width up: %v %v %v", err, rec.Header(), rec.Code)
	}
	if rec.Header().Get("ETag") != "" || rec.Header().Get("Vary") == "" || rec.Body.Len() >= src.Len() {
		t.Fatalf("headers are about what is sent: %v", rec.Header())
	}
	rec = get("/a.jpg", "*/*")
	if cfg, err := jpeg.DecodeConfig(rec.Body); err != nil || cfg.Width != 640 {
		t.Fatalf("an old browser gets a jpeg, no wider than allowed: %v %v", cfg, err)
	}
	if rec = get("/a.txt", "image/webp"); rec.Body.String() != "text" {
		t.Fatalf("anything else passes: %q", rec.Body)
	}
}

func TestOrientation(t *testing.T) {
	// A JPEG that says "turn me a quarter to the right": APP1, TIFF, one tag.
	tiff := append([]byte("II*\x00"), binary.LittleEndian.AppendUint32(nil, 8)...)
	tiff = append(tiff, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0)
	seg := append([]byte("Exif\x00\x00"), tiff...)
	b := append([]byte{0xFF, 0xD8, 0xFF, 0xE1}, binary.BigEndian.AppendUint16(nil, uint16(len(seg)+2))...)
	b = append(b, seg...)
	if o := orientation(b); o != 6 {
		t.Fatalf("orientation %d", o)
	}
	src := image.NewNRGBA(image.Rect(0, 0, 2, 1))
	src.Set(0, 0, color.White)
	if got := turned(src, 6); got.Rect.Dx() != 1 || got.Rect.Dy() != 2 || got.NRGBAAt(0, 0).R != 255 {
		t.Fatalf("turned: %v", got.Rect)
	}
}
