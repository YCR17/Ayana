// Package waf is pipeline slot 3: Coraza with the OWASP Core Rule Set, in detection
// (watch, log only) or prevention (block) mode, plus per-endpoint rule exclusions created
// from the dashboard's rule debugger ("Allow for this endpoint only").
//
// Compiling the CRS takes a moment and some memory, so one WAF is built per distinct setting
// (mode, paranoia, threshold, exclusions) and shared by every site that uses it. Route
// changes never touch it; only changing a site's firewall settings builds a new one.
package waf
