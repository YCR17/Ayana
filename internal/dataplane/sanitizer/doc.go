// Package sanitizer is pipeline slot 6, the response DLP. Healthy responses
// stream through unbuffered; matching error responses are buffered,
// decompressed and rewritten (full rewrite, JSON key mutation via gjson/sjson,
// or JSON allowlist), with the raw body kept for forensics under its ray_id.
package sanitizer
