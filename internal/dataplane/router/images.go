package router

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"github.com/gen2brain/webp"
	"golang.org/x/image/draw"
)

/* Smaller pictures at the edge: JPEG and PNG answers can be scaled down (?w=640, or the step's
widest) and sent as WebP to browsers that read it. Anything else, and anything too big to work
on, passes as it came. */

const (
	imageMaxBytes  = 15 << 20
	imageMaxPixels = 40_000_000
	imageKeep      = 64 << 20 // of finished pictures, so each is made once
)

// The widths ?w= is rounded up to: a visitor can't make the edge draw thousands of sizes.
var imageWidths = []int{64, 128, 256, 320, 480, 640, 768, 960, 1280, 1600, 1920, 2560, 3840}

var (
	imageTurns = make(chan struct{}, max(1, runtime.NumCPU()/2)) // pictures worked on at once
	imageMu    sync.Mutex
	imageMade  = map[string][]byte{} // "" (nil) stands for: the original is the better one
	imageHeld  int
)

func (rt *Router) imagesStep(x *exchange, n *node, retryable bool) bool {
	if x.r.Method != http.MethodGet {
		return rt.next(x, n, retryable)
	}
	orig, origW := x.r, x.w
	defer func() { x.r, x.w = orig, origW }()
	r := orig.Clone(orig.Context())
	r.Header.Del("Accept-Encoding")
	r.Header.Del("Range")
	r.Header.Del("If-Range")
	x.r = r
	w := &imageWriter{ResponseWriter: origW}
	x.w = w
	failed := rt.next(x, n, retryable)
	if w.hold {
		w.finish(n, orig)
	}
	return failed
}

// imageWriter holds a picture until it is whole; everything else goes straight through.
type imageWriter struct {
	http.ResponseWriter
	status int
	hold   bool
	buf    bytes.Buffer
}

func (w *imageWriter) WriteHeader(code int) {
	if w.status != 0 {
		return
	}
	if code < 200 {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	w.status = code
	h := w.Header()
	ct, _, _ := strings.Cut(strings.ToLower(h.Get("Content-Type")), ";")
	size, err := strconv.Atoi(h.Get("Content-Length"))
	enc := h.Get("Content-Encoding")
	if code == http.StatusOK && (ct == "image/jpeg" || ct == "image/png") && (enc == "" || enc == "identity") &&
		(err != nil || size <= imageMaxBytes) && !strings.Contains(h.Get("Cache-Control"), "no-transform") {
		w.hold = true
		return
	}
	w.ResponseWriter.WriteHeader(code)
}

// release gives up on a held picture and sends what has come as it is.
func (w *imageWriter) release() error {
	w.hold = false
	w.ResponseWriter.WriteHeader(w.status)
	_, err := w.ResponseWriter.Write(w.buf.Bytes())
	w.buf.Reset()
	return err
}

func (w *imageWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.WriteHeader(http.StatusOK)
	}
	if !w.hold {
		return w.ResponseWriter.Write(p)
	}
	if w.buf.Len()+len(p) > imageMaxBytes {
		if err := w.release(); err != nil {
			return 0, err
		}
		return w.ResponseWriter.Write(p)
	}
	return w.buf.Write(p)
}

func (w *imageWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok && !w.hold {
		f.Flush()
	}
}

func (w *imageWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *imageWriter) finish(n *node, r *http.Request) {
	body := w.buf.Bytes()
	asWebP := n.cfg.WebP && strings.Contains(r.Header.Get("Accept"), "image/webp")
	width := n.cfg.MaxWidth
	if asked, err := strconv.Atoi(r.URL.Query().Get("w")); err == nil && asked > 0 {
		for _, step := range imageWidths {
			if step >= asked {
				if width == 0 || step < width {
					width = step
				}
				break
			}
		}
	}
	h := w.Header()
	if n.cfg.WebP {
		h.Add("Vary", "Accept")
	}
	out, kind := optimised(body, width, asWebP, n.cfg.Quality)
	if out == nil {
		_ = w.release()
		return
	}
	for _, k := range []string{"ETag", "Content-MD5", "Digest", "Accept-Ranges"} {
		h.Del(k) // they describe the original
	}
	h.Set("Content-Type", kind)
	h.Set("Content-Length", strconv.Itoa(len(out)))
	w.hold = false
	w.ResponseWriter.WriteHeader(w.status)
	_, _ = w.ResponseWriter.Write(out)
}

// optimised is the picture to send instead, or nil to send the original.
func optimised(body []byte, width int, asWebP bool, quality int) ([]byte, string) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(body))
	if err != nil || (format != "jpeg" && format != "png") || cfg.Width*cfg.Height > imageMaxPixels {
		return nil, ""
	}
	if format == "png" && bytes.Contains(body, []byte("acTL")) {
		return nil, "" // it moves
	}
	turn := 1
	if format == "jpeg" {
		turn = orientation(body)
	}
	shownW := cfg.Width
	if turn >= 5 {
		shownW = cfg.Height // it is shown on its side
	}
	smaller := width > 0 && width < shownW
	if !smaller && !asWebP {
		return nil, "" // nothing to gain by drawing it again
	}
	kind := "image/" + format
	if asWebP {
		kind = "image/webp"
	}
	if quality <= 0 || quality > 100 {
		quality = 80
	}
	if !smaller {
		width = shownW
	}
	key := fmt.Sprintf("%x %d %s %d", sha256.Sum256(body), width, kind, quality)
	imageMu.Lock()
	made, ok := imageMade[key]
	imageMu.Unlock()
	if ok {
		return made, kind
	}

	imageTurns <- struct{}{}
	defer func() { <-imageTurns }()
	src, _, err := image.Decode(bytes.NewReader(body))
	if err != nil {
		return nil, ""
	}
	// Scale first, then turn: turning is cheaper on the small one.
	b := src.Bounds()
	nw, nh := b.Dx(), b.Dy()
	if smaller {
		f := float64(width) / float64(shownW)
		nw, nh = max(1, int(float64(nw)*f+.5)), max(1, int(float64(nh)*f+.5))
	}
	pic := image.NewNRGBA(image.Rect(0, 0, nw, nh))
	if smaller {
		draw.CatmullRom.Scale(pic, pic.Bounds(), src, b, draw.Src, nil)
	} else {
		draw.Draw(pic, pic.Bounds(), src, b.Min, draw.Src)
	}
	pic = turned(pic, turn)

	var out bytes.Buffer
	switch {
	case asWebP:
		// A PNG is usually a logo or a screenshot: every pixel kept.
		err = webp.Encode(&out, pic, webp.Options{Quality: quality, Lossless: format == "png", Method: webp.DefaultMethod})
	case format == "jpeg":
		err = jpeg.Encode(&out, pic, &jpeg.Options{Quality: quality})
	default:
		err = png.Encode(&out, pic)
	}
	if err != nil {
		return nil, ""
	}
	made = out.Bytes()
	if !smaller && len(made) >= len(body) {
		made = nil
	}
	imageMu.Lock()
	defer imageMu.Unlock()
	for k, v := range imageMade { // make room: which ones go does not matter much
		if imageHeld+len(made) <= imageKeep && len(imageMade) < 4096 {
			break
		}
		imageHeld -= len(v)
		delete(imageMade, k)
	}
	imageHeld += len(made) - len(imageMade[key])
	imageMade[key] = made
	return made, kind
}

// orientation is how a JPEG says it is to be shown (EXIF tag 0x0112), 1 when it says nothing.
// Drawing it again drops the tag, so the pixels themselves have to be turned.
func orientation(b []byte) int {
	for i := 2; i+4 <= len(b) && b[i] == 0xFF; {
		marker, size := b[i+1], int(binary.BigEndian.Uint16(b[i+2:]))
		if marker == 0xDA || size < 2 || i+2+size > len(b) {
			break
		}
		seg := b[i+4 : i+2+size]
		i += 2 + size
		if marker != 0xE1 || len(seg) < 14 || string(seg[:6]) != "Exif\x00\x00" {
			continue
		}
		t := seg[6:]
		var order binary.ByteOrder = binary.BigEndian
		if string(t[:2]) == "II" {
			order = binary.LittleEndian
		}
		dir := int(order.Uint32(t[4:]))
		if dir < 8 || dir+2 > len(t) {
			return 1
		}
		for k, at := 0, dir+2; k < int(order.Uint16(t[dir:])) && at+12 <= len(t); k, at = k+1, at+12 {
			if order.Uint16(t[at:]) == 0x0112 {
				if v := int(order.Uint16(t[at+8:])); v >= 1 && v <= 8 {
					return v
				}
				return 1
			}
		}
		return 1
	}
	return 1
}

// turned applies an EXIF orientation.
func turned(src *image.NRGBA, o int) *image.NRGBA {
	if o <= 1 || o > 8 {
		return src
	}
	w, h := src.Rect.Dx(), src.Rect.Dy()
	nw, nh := w, h
	if o >= 5 {
		nw, nh = h, w
	}
	dst := image.NewNRGBA(image.Rect(0, 0, nw, nh))
	for y := range h {
		for x := range w {
			var dx, dy int
			switch o {
			case 2:
				dx, dy = w-1-x, y
			case 3:
				dx, dy = w-1-x, h-1-y
			case 4:
				dx, dy = x, h-1-y
			case 5:
				dx, dy = y, x
			case 6:
				dx, dy = h-1-y, x
			case 7:
				dx, dy = h-1-y, w-1-x
			case 8:
				dx, dy = y, w-1-x
			}
			copy(dst.Pix[dst.PixOffset(dx, dy):][:4], src.Pix[src.PixOffset(x, y):][:4])
		}
	}
	return dst
}
