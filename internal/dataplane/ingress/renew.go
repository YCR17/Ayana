package ingress

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddytls"
	"github.com/caddyserver/certmagic"

	"ayana/pkg/config"
)

// Why a renewal was not even tried.
var (
	ErrNothingToRenew = errors.New("this site has no certificate Ayana issues, so there is nothing to renew")
	ErrRenewing       = errors.New("a renewal is already running; wait for it to finish")
)

// Renew gets a new certificate for one of sites now, due or not, and starts serving it. The
// old certificate keeps serving until the new one is stored, so a failed renewal changes
// nothing.
func (in *Ingress) Renew(ctx context.Context, sites []config.Domain, siteID string) error {
	i := slices.IndexFunc(sites, func(d config.Domain) bool { return d.ID == siteID })
	if i < 0 {
		return ErrNothingToRenew
	}
	switch sites[i].CertMode() {
	case "auto", "internal", "wildcard":
	default:
		return ErrNothingToRenew
	}
	if !in.Running() {
		return errors.New("HTTPS is not running yet")
	}
	if !in.renewing.CompareAndSwap(false, true) {
		return ErrRenewing
	}
	defer in.renewing.Store(false)

	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	for _, name := range names(sites[i]) {
		if err := in.issue(ctx, name); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
	}
	return in.reread(sites, i)
}

// issue stores a new certificate for name, from the issuers Caddy uses for it.
func (in *Ingress) issue(ctx context.Context, name string) error {
	app, err := caddy.ActiveContext().AppIfConfigured("tls")
	if err != nil {
		return err
	}
	tlsApp, ok := app.(*caddytls.TLS)
	if !ok || tlsApp.Automation == nil {
		return ErrNothingToRenew
	}
	var issuers []certmagic.Issuer
	for _, p := range tlsApp.Automation.Policies {
		if slices.Contains(p.Subjects(), name) {
			issuers = p.Issuers
			break
		}
	}
	if len(issuers) == 0 {
		return ErrNothingToRenew
	}

	// certmagic retries a failure for weeks; the person asking wants to hear about it now.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var failed error
	var magic *certmagic.Config
	cache := certmagic.NewCache(certmagic.CacheOptions{
		GetConfigForCert: func(certmagic.Certificate) (*certmagic.Config, error) { return magic, nil },
		Logger:           caddy.Log(),
	})
	defer cache.Stop()
	magic = certmagic.New(cache, certmagic.Config{
		Storage: &certmagic.FileStorage{Path: in.cfg.DataDir},
		Issuers: issuers,
		Logger:  caddy.Log(),
		OnEvent: func(_ context.Context, event string, data map[string]any) error {
			if event == "cert_failed" {
				failed, _ = data["error"].(error)
				cancel()
			}
			return nil
		},
	})
	err = magic.RenewCertAsync(ctx, name, true)
	if failed != nil {
		return failed
	}
	return err
}

// reread makes Caddy serve what is stored now. It keeps a certificate it already holds in
// memory, so the site is first taken out of the settings and then put back.
func (in *Ingress) reread(sites []config.Domain, i int) error {
	without := slices.Clone(sites)
	without[i].Cert.Mode = "none"
	gap, _, err := in.document(without)
	if err != nil {
		return err
	}
	doc, key, err := in.document(slices.Clone(sites))
	if err != nil {
		return err
	}
	in.mu.Lock()
	defer in.mu.Unlock()
	if !in.running {
		return nil
	}
	if err := caddy.Load(gap, false); err != nil {
		return fmt.Errorf("caddy: %w", err)
	}
	if err := caddy.Load(doc, false); err != nil {
		in.key = "" // the next Apply loads the settings again
		return fmt.Errorf("caddy: %w", err)
	}
	in.key = key
	return nil
}
