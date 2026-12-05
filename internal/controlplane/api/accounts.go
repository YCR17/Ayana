package api

import (
	"context"
	"errors"
	"net/http"
	"net/mail"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"

	"ayana/internal/dataplane/edgeguard"
	"ayana/internal/store"
)

/*
  Signing in to the dashboard, and the people who can.

  The first person to open the dashboard creates their account (POST /v1/auth/setup); until
  then the API stays open, as it always was, so an existing setup keeps working. After that
  every call needs a session token (POST /v1/auth/login, with username or email) or a personal
  API token, sent as "Authorization: Bearer …". AYANA_TOKEN, when set, still works as a
  master key. Every user has the same access; there is no email verification.
*/

type ctxKey struct{}

type caller struct {
	user store.User
	kind string // session | token
	key  string // session hash or token id
}

func callerFrom(r *http.Request) *caller {
	c, _ := r.Context().Value(ctxKey{}).(*caller)
	return c
}

// authorize is the API's front door; see api.go auth().
func (s *Server) authorize(w http.ResponseWriter, r *http.Request) (*http.Request, bool) {
	if got := bearer(r); got != "" {
		if u, kind, key, err := s.Store.UserBySecret(r.Context(), got); err == nil {
			return r.WithContext(context.WithValue(r.Context(), ctxKey{}, &caller{user: u, kind: kind, key: key})), true
		}
	}
	if s.Token == "" {
		if has, err := s.Store.HasUsers(r.Context()); err == nil && !has {
			return r, true // nobody can sign in yet: open, as before accounts existed
		}
	}
	reply(w, http.StatusUnauthorized, apiError{Error: "Sign in to continue"})
	return r, false
}

func bearer(r *http.Request) string {
	got := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	if r.URL.Path == "/v1/ws" && got == "" {
		got = r.URL.Query().Get("token") // browsers can't set headers on WebSocket
	}
	return got
}

func (s *Server) accountRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /v1/auth/status", s.authStatus)
	m.HandleFunc("POST /v1/auth/setup", s.authSetup)
	m.HandleFunc("POST /v1/auth/login", s.authLogin)
	m.HandleFunc("POST /v1/auth/logout", s.authLogout)

	m.HandleFunc("GET /v1/me", s.me)
	m.HandleFunc("PUT /v1/me", s.updateMe)
	m.HandleFunc("POST /v1/me/password", s.changePassword)
	m.HandleFunc("GET /v1/me/sessions", s.mySessions)
	m.HandleFunc("DELETE /v1/me/sessions/{id}", s.endMySession)
	m.HandleFunc("POST /v1/me/sessions/end-others", s.endOtherSessions)
	m.HandleFunc("GET /v1/me/tokens", s.myTokens)
	m.HandleFunc("POST /v1/me/tokens", s.createMyToken)
	m.HandleFunc("DELETE /v1/me/tokens/{id}", s.deleteMyToken)

	m.HandleFunc("GET /v1/users", s.listAccounts)
	m.HandleFunc("POST /v1/users", s.addAccount)
	m.HandleFunc("PUT /v1/users/{id}", s.updateAccount)
	m.HandleFunc("DELETE /v1/users/{id}", s.removeAccount)
}

/* ---------------- checks ---------------- */

const minPassword = 10

func validEmail(e string) bool {
	a, err := mail.ParseAddress(e)
	return err == nil && a.Address == e
}

type profile struct {
	Name     string `json:"name"`
	Username string `json:"username"`
	Email    string `json:"email"`
	Password string `json:"password"`
}

// check returns what is wrong with a new or changed profile; fields left empty are skipped
// unless they are required.
func (p profile) check(requireAll bool) string {
	name, user, email := strings.TrimSpace(p.Name), strings.ToLower(strings.TrimSpace(p.Username)), strings.TrimSpace(p.Email)
	switch {
	case requireAll && name == "":
		return "Write a name"
	case (requireAll || user != "") && !store.ValidUsername(user):
		return "Usernames are 3–32 lowercase letters, digits, dots, dashes or underscores"
	case (requireAll || email != "") && !validEmail(email):
		return "Write an email address, like you@example.com"
	case requireAll && len(p.Password) < minPassword:
		return "Passwords need at least 10 characters"
	}
	return ""
}

func taken(w http.ResponseWriter) {
	reply(w, http.StatusConflict, apiError{Error: "Someone already uses that username or email"})
}

// clientIP is who is really asking. In Docker the dashboard forwards the browser's calls (and
// Traefik or Cloudflare may sit in front of it), so the connection comes from a proxy; with
// those hops in -trusted-proxies their X-Forwarded-For is believed, so wrong passwords count
// per person and sessions show where people really are. Anyone else's headers are ignored.
func (s *Server) clientIP(r *http.Request) string {
	return edgeguard.Resolve(r, edgeguard.ParseIPList(s.Trusted)).ClientIP
}

// Too many wrong passwords from one address pause sign-in for it.
type failTracker struct {
	mu   sync.Mutex
	seen map[string][]time.Time
}

var loginFails = &failTracker{seen: map[string][]time.Time{}}

const (
	failWindow = 10 * time.Minute
	failLimit  = 8
)

func (f *failTracker) blocked(ip string, now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := f.seen[ip][:0]
	for _, t := range f.seen[ip] {
		if now.Sub(t) < failWindow {
			kept = append(kept, t)
		}
	}
	f.seen[ip] = kept
	return len(kept) >= failLimit
}

func (f *failTracker) fail(ip string, now time.Time) {
	f.mu.Lock()
	f.seen[ip] = append(f.seen[ip], now)
	f.mu.Unlock()
}

func (f *failTracker) clear(ip string) {
	f.mu.Lock()
	delete(f.seen, ip)
	f.mu.Unlock()
}

/* ---------------- signing in ---------------- */

func (s *Server) authStatus(w http.ResponseWriter, r *http.Request) {
	has, err := s.Store.HasUsers(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	out := map[string]any{"setup_needed": !has, "signed_in": false}
	if got := bearer(r); got != "" {
		if u, _, _, err := s.Store.UserBySecret(r.Context(), got); err == nil {
			out["signed_in"], out["user"] = true, u
		} else if s.Token != "" && got == s.Token {
			out["signed_in"], out["master_key"] = true, true
		}
	}
	reply(w, 200, out)
}

func (s *Server) signIn(w http.ResponseWriter, r *http.Request, u store.User, status int) {
	token, sess, err := s.Store.CreateSession(r.Context(), u.ID, r.UserAgent(), s.clientIP(r))
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, status, map[string]any{"token": token, "user": u, "expires_at": sess.ExpiresAt})
}

// authSetup creates the first account, once, when nobody can sign in yet.
func (s *Server) authSetup(w http.ResponseWriter, r *http.Request) {
	var b profile
	if !decode(w, r, &b) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	has, err := s.Store.HasUsers(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	if has {
		reply(w, http.StatusConflict, apiError{Error: "This edge already has an account. Sign in instead."})
		return
	}
	if msg := b.check(true); msg != "" {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: msg})
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(b.Password), bcrypt.DefaultCost)
	if err != nil {
		s.fail(w, err)
		return
	}
	u, err := s.Store.CreateUser(r.Context(), b.Username, b.Email, b.Name, string(hash))
	if err != nil {
		s.fail(w, err)
		return
	}
	s.Log.Info("first account created", "username", u.Username)
	s.signIn(w, r, u, http.StatusCreated)
}

func (s *Server) authLogin(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Login    string `json:"login"` // username or email
		Password string `json:"password"`
	}
	if !decode(w, r, &b) {
		return
	}
	ip, t := s.clientIP(r), time.Now()
	if loginFails.blocked(ip, t) {
		reply(w, http.StatusTooManyRequests, apiError{Error: "Too many wrong passwords. Wait a few minutes and try again."})
		return
	}
	u, err := s.Store.UserByLogin(r.Context(), b.Login)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		s.fail(w, err)
		return
	}
	// Compare against something even for unknown names, so timing doesn't tell which exist.
	hash := u.Hash
	if hash == "" {
		hash = "$2a$10$7EqJtq98hPqEX7fNZaFWoOhi5BWX4Z6aJrVb0qIqD5b2VXr8oQ7lm"
	}
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(b.Password)) != nil || err != nil {
		loginFails.fail(ip, t)
		reply(w, http.StatusUnauthorized, apiError{Error: "That username and password don’t match"})
		return
	}
	loginFails.clear(ip)
	s.signIn(w, r, u, http.StatusOK)
}

func (s *Server) authLogout(w http.ResponseWriter, r *http.Request) {
	if u, kind, key, err := s.Store.UserBySecret(r.Context(), bearer(r)); err == nil && kind == "session" {
		_ = s.Store.EndSession(r.Context(), u.ID, key)
	}
	w.WriteHeader(http.StatusNoContent)
}

/* ---------------- my profile ---------------- */

// signedIn returns the caller, or answers 401 when the request came without a person
// (the master key, or an edge nobody has set up yet).
func signedIn(w http.ResponseWriter, r *http.Request) *caller {
	c := callerFrom(r)
	if c == nil {
		reply(w, http.StatusUnauthorized, apiError{Error: "Sign in as a person to see a profile"})
	}
	return c
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	if c := signedIn(w, r); c != nil {
		reply(w, 200, c.user)
	}
}

func (s *Server) updateMe(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	var b profile
	if !decode(w, r, &b) {
		return
	}
	if msg := b.check(false); msg != "" {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: msg})
		return
	}
	// Changing what you sign in with asks for your password.
	newEmail := strings.TrimSpace(b.Email) != "" && !strings.EqualFold(strings.TrimSpace(b.Email), c.user.Email)
	newUser := strings.TrimSpace(b.Username) != "" && !strings.EqualFold(strings.TrimSpace(b.Username), c.user.Username)
	if (newEmail || newUser) && bcrypt.CompareHashAndPassword([]byte(c.user.Hash), []byte(b.Password)) != nil {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Your current password is needed to change your username or email"})
		return
	}
	u, err := s.Store.UpdateUser(r.Context(), c.user.ID, b.Username, b.Email, b.Name)
	if errors.Is(err, store.ErrConflict) {
		taken(w)
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, u)
}

func (s *Server) changePassword(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	var b struct {
		Current string `json:"current"`
		Next    string `json:"next"`
	}
	if !decode(w, r, &b) {
		return
	}
	if bcrypt.CompareHashAndPassword([]byte(c.user.Hash), []byte(b.Current)) != nil {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Your current password is not right"})
		return
	}
	if len(b.Next) < minPassword {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Passwords need at least 10 characters"})
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(b.Next), bcrypt.DefaultCost)
	if err != nil {
		s.fail(w, err)
		return
	}
	keep := ""
	if c.kind == "session" {
		keep = c.key
	}
	if err := s.Store.SetPassword(r.Context(), c.user.ID, string(hash), keep); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) mySessions(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	list, err := s.Store.ListSessions(r.Context(), c.user.ID)
	if err != nil {
		s.fail(w, err)
		return
	}
	for i := range list {
		list[i].Current = c.kind == "session" && strings.HasPrefix(c.key, list[i].ID)
	}
	reply(w, 200, list)
}

func (s *Server) endMySession(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	if err := s.Store.EndSession(r.Context(), c.user.ID, r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) endOtherSessions(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	keep := ""
	if c.kind == "session" {
		keep = c.key
	}
	if err := s.Store.EndOtherSessions(r.Context(), c.user.ID, keep); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) myTokens(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	list, err := s.Store.ListTokens(r.Context(), c.user.ID)
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, list)
}

func (s *Server) createMyToken(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	var b struct {
		Label string `json:"label"`
	}
	if !decode(w, r, &b) {
		return
	}
	label := strings.TrimSpace(b.Label)
	if label == "" {
		label = "Unnamed token"
	}
	secret, tk, err := s.Store.CreateToken(r.Context(), c.user.ID, label)
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, http.StatusCreated, map[string]any{"token": secret, "item": tk})
}

func (s *Server) deleteMyToken(w http.ResponseWriter, r *http.Request) {
	c := signedIn(w, r)
	if c == nil {
		return
	}
	if err := s.Store.DeleteToken(r.Context(), c.user.ID, r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

/* ---------------- users ---------------- */

func (s *Server) listAccounts(w http.ResponseWriter, r *http.Request) {
	list, err := s.Store.ListUsers(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, 200, list)
}

// addAccount adds a person with a first password, which they can change from their profile.
func (s *Server) addAccount(w http.ResponseWriter, r *http.Request) {
	var b profile
	if !decode(w, r, &b) {
		return
	}
	if msg := b.check(true); msg != "" {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: msg})
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(b.Password), bcrypt.DefaultCost)
	if err != nil {
		s.fail(w, err)
		return
	}
	u, err := s.Store.CreateUser(r.Context(), b.Username, b.Email, b.Name, string(hash))
	if errors.Is(err, store.ErrConflict) {
		taken(w)
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	reply(w, http.StatusCreated, u)
}

// updateAccount changes someone's name, username or email, and can set a new password for
// them (which signs them out everywhere).
func (s *Server) updateAccount(w http.ResponseWriter, r *http.Request) {
	var b profile
	if !decode(w, r, &b) {
		return
	}
	if msg := b.check(false); msg != "" {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: msg})
		return
	}
	if b.Password != "" && len(b.Password) < minPassword {
		reply(w, http.StatusUnprocessableEntity, apiError{Error: "Passwords need at least 10 characters"})
		return
	}
	u, err := s.Store.UpdateUser(r.Context(), r.PathValue("id"), b.Username, b.Email, b.Name)
	if errors.Is(err, store.ErrConflict) {
		taken(w)
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	if b.Password != "" {
		hash, err := bcrypt.GenerateFromPassword([]byte(b.Password), bcrypt.DefaultCost)
		if err != nil {
			s.fail(w, err)
			return
		}
		keep := ""
		if c := callerFrom(r); c != nil && c.user.ID == u.ID && c.kind == "session" {
			keep = c.key // setting your own password here keeps this browser signed in
		}
		if err := s.Store.SetPassword(r.Context(), u.ID, string(hash), keep); err != nil {
			s.fail(w, err)
			return
		}
	}
	reply(w, 200, u)
}

func (s *Server) removeAccount(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	target, err := s.Store.GetUser(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	if c := callerFrom(r); c != nil && c.user.ID == target.ID {
		reply(w, http.StatusForbidden, apiError{Error: "You can’t remove yourself"})
		return
	}
	list, err := s.Store.ListUsers(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	if len(list) < 2 {
		reply(w, http.StatusConflict, apiError{Error: "Keep at least one user, or nobody can sign in"})
		return
	}
	if err := s.Store.DeleteUser(r.Context(), target.ID); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
