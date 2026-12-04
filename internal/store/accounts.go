package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

/*
  People who sign in to the dashboard, their sessions and personal API tokens.

  Every user has the same access. The tables are created on first use (CREATE TABLE IF NOT
  EXISTS) instead of through the numbered migrations, so this file stands on its own. Session
  and token secrets are never stored: only their SHA-256.
*/

// User is a person who can sign in. Hash never leaves the edge.
type User struct {
	ID        string     `json:"id"`
	Username  string     `json:"username"`
	Email     string     `json:"email"`
	Name      string     `json:"name"`
	Hash      string     `json:"-"`
	CreatedAt time.Time  `json:"created_at"`
	LastLogin *time.Time `json:"last_login,omitempty"`
}

// Session is one signed-in browser or device.
type Session struct {
	ID        string    `json:"id"` // first 12 hex chars of the token hash; safe to show
	UserID    string    `json:"-"`
	CreatedAt time.Time `json:"created_at"`
	LastSeen  time.Time `json:"last_seen"`
	ExpiresAt time.Time `json:"expires_at"`
	UserAgent string    `json:"user_agent"`
	IP        string    `json:"ip"`
	Current   bool      `json:"current,omitempty"`
}

// Token is a personal API token, for scripts and CI. Its secret is shown once.
type Token struct {
	ID        string     `json:"id"`
	UserID    string     `json:"-"`
	Label     string     `json:"label"`
	Prefix    string     `json:"prefix"`
	CreatedAt time.Time  `json:"created_at"`
	LastUsed  *time.Time `json:"last_used,omitempty"`
}

// SessionTTL is how long a sign-in lasts without being used.
const SessionTTL = 14 * 24 * time.Hour

var usernameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)

// ValidUsername: 3–32 lowercase letters, digits, dots, dashes or underscores.
func ValidUsername(u string) bool { return usernameRe.MatchString(u) }

type accounts struct {
	once     sync.Once
	err      error
	mu       sync.Mutex
	hasUsers *bool // cached; nil until first asked
}

var accountsSchema = []string{
	`CREATE TABLE IF NOT EXISTS users (
		id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
		hash TEXT NOT NULL, created_at TEXT NOT NULL, last_login TEXT)`,
	`CREATE TABLE IF NOT EXISTS sessions (
		token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen TEXT NOT NULL,
		expires_at TEXT NOT NULL, user_agent TEXT NOT NULL, ip TEXT NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`,
	`CREATE TABLE IF NOT EXISTS user_tokens (
		id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, prefix TEXT NOT NULL,
		hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used TEXT)`,
}

func (s *Store) acc(ctx context.Context) error {
	s.accounts.once.Do(func() {
		for _, q := range accountsSchema {
			if _, err := s.db.ExecContext(ctx, q); err != nil {
				s.accounts.err = err
				return
			}
		}
		s.accounts.err = s.upgradeUsers(ctx)
	})
	return s.accounts.err
}

// upgradeUsers brings a users table from the first accounts release (with roles, without
// usernames) to this one: each person gets a username from their email, and roles go.
func (s *Store) upgradeUsers(ctx context.Context) error {
	cols := map[string]bool{}
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(users)`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var cid, notNull, pk int
		var name, typ string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			rows.Close()
			return err
		}
		cols[name] = true
	}
	rows.Close()
	if cols["username"] && !cols["role"] {
		return nil
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if !cols["username"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE users ADD COLUMN username TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
		list, err := tx.QueryContext(ctx, `SELECT id, email FROM users ORDER BY created_at`)
		if err != nil {
			return err
		}
		type row struct{ id, email string }
		var all []row
		for list.Next() {
			var r row
			if err := list.Scan(&r.id, &r.email); err != nil {
				list.Close()
				return err
			}
			all = append(all, r)
		}
		list.Close()
		used := map[string]bool{}
		for _, r := range all {
			name := usernameFrom(r.email, used)
			used[name] = true
			if _, err := tx.ExecContext(ctx, `UPDATE users SET username = ? WHERE id = ?`, name, r.id); err != nil {
				return err
			}
		}
	}
	if _, err := tx.ExecContext(ctx, `CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users (username)`); err != nil {
		return err
	}
	if cols["role"] {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE users DROP COLUMN role`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// usernameFrom makes a valid, unused username from the part of an email before the @.
func usernameFrom(email string, used map[string]bool) string {
	local := strings.ToLower(strings.SplitN(email, "@", 2)[0])
	var b strings.Builder
	for _, c := range local {
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-' {
			b.WriteRune(c)
		}
	}
	base := strings.TrimLeft(b.String(), "._-")
	if len(base) > 28 {
		base = base[:28]
	}
	for len(base) < 3 {
		base += "0"
	}
	name := base
	for i := 2; used[name]; i++ {
		name = base + strconv.Itoa(i)
	}
	return name
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// HashSecret is how session and token secrets are stored.
func HashSecret(secret string) string {
	h := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(h[:])
}

func parseTime(s sql.NullString) *time.Time {
	if !s.Valid || s.String == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339Nano, s.String)
	if err != nil {
		return nil
	}
	return &t
}

/* ---------------- users ---------------- */

// HasUsers reports whether anyone can sign in yet. Until then the API stays open so the
// first person can create their account.
func (s *Store) HasUsers(ctx context.Context) (bool, error) {
	if err := s.acc(ctx); err != nil {
		return false, err
	}
	s.accounts.mu.Lock()
	defer s.accounts.mu.Unlock()
	if s.accounts.hasUsers != nil {
		return *s.accounts.hasUsers, nil
	}
	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM users`).Scan(&n); err != nil {
		return false, err
	}
	v := n > 0
	s.accounts.hasUsers = &v
	return v, nil
}

func (s *Store) forgetUserCount() {
	s.accounts.mu.Lock()
	s.accounts.hasUsers = nil
	s.accounts.mu.Unlock()
}

const userCols = `id, username, email, name, hash, created_at, last_login`

func scanUser(sc interface{ Scan(...any) error }) (User, error) {
	var u User
	var created string
	var last sql.NullString
	if err := sc.Scan(&u.ID, &u.Username, &u.Email, &u.Name, &u.Hash, &created, &last); err != nil {
		return u, err
	}
	u.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	u.LastLogin = parseTime(last)
	return u, nil
}

func norm(s string) string { return strings.ToLower(strings.TrimSpace(s)) }

// CreateUser adds a person. hash is a bcrypt hash made by the caller.
func (s *Store) CreateUser(ctx context.Context, username, email, name, hash string) (User, error) {
	if err := s.acc(ctx); err != nil {
		return User{}, err
	}
	u := User{ID: "usr_" + randHex(6), Username: norm(username), Email: norm(email), Name: strings.TrimSpace(name), Hash: hash, CreatedAt: time.Now().UTC()}
	_, err := s.db.ExecContext(ctx, `INSERT INTO users (id, username, email, name, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		u.ID, u.Username, u.Email, u.Name, u.Hash, now())
	if isUnique(err) {
		return u, ErrConflict
	}
	s.forgetUserCount()
	return u, err
}

func (s *Store) ListUsers(ctx context.Context) ([]User, error) {
	if err := s.acc(ctx); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+userCols+` FROM users ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (s *Store) GetUser(ctx context.Context, id string) (User, error) {
	if err := s.acc(ctx); err != nil {
		return User{}, err
	}
	u, err := scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return u, ErrNotFound
	}
	return u, err
}

// UserByLogin finds someone by their username or email.
func (s *Store) UserByLogin(ctx context.Context, login string) (User, error) {
	if err := s.acc(ctx); err != nil {
		return User{}, err
	}
	l := norm(login)
	u, err := scanUser(s.db.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE username = ? OR email = ?`, l, l))
	if errors.Is(err, sql.ErrNoRows) {
		return u, ErrNotFound
	}
	return u, err
}

// UpdateUser changes username, email and name (empty strings leave a field as it is).
func (s *Store) UpdateUser(ctx context.Context, id, username, email, name string) (User, error) {
	u, err := s.GetUser(ctx, id)
	if err != nil {
		return u, err
	}
	if username != "" {
		u.Username = norm(username)
	}
	if email != "" {
		u.Email = norm(email)
	}
	if name != "" {
		u.Name = strings.TrimSpace(name)
	}
	_, err = s.db.ExecContext(ctx, `UPDATE users SET username = ?, email = ?, name = ? WHERE id = ?`, u.Username, u.Email, u.Name, id)
	if isUnique(err) {
		return u, ErrConflict
	}
	return u, err
}

// SetPassword stores a new bcrypt hash and signs the person out everywhere but keep (a
// session token hash, or "" for everywhere).
func (s *Store) SetPassword(ctx context.Context, id, hash, keep string) error {
	if _, err := s.GetUser(ctx, id); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE users SET hash = ? WHERE id = ?`, hash, id); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`, id, keep)
	return err
}

// DeleteUser removes a person with their sessions and tokens.
func (s *Store) DeleteUser(ctx context.Context, id string) error {
	if err := s.acc(ctx); err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `DELETE FROM users WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	for _, q := range []string{`DELETE FROM sessions WHERE user_id = ?`, `DELETE FROM user_tokens WHERE user_id = ?`} {
		if _, err := tx.ExecContext(ctx, q, id); err != nil {
			return err
		}
	}
	s.forgetUserCount()
	return tx.Commit()
}

/* ---------------- sessions ---------------- */

// CreateSession signs a person in and returns the secret token for the browser.
func (s *Store) CreateSession(ctx context.Context, userID, userAgent, ip string) (string, Session, error) {
	if err := s.acc(ctx); err != nil {
		return "", Session{}, err
	}
	token := "ays_" + randHex(24)
	h := HashSecret(token)
	t := time.Now().UTC()
	sess := Session{ID: h[:12], UserID: userID, CreatedAt: t, LastSeen: t, ExpiresAt: t.Add(SessionTTL), UserAgent: clipStr(userAgent, 200), IP: ip}
	_, err := s.db.ExecContext(ctx, `INSERT INTO sessions (token_hash, user_id, created_at, last_seen, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		h, userID, t.Format(time.RFC3339Nano), t.Format(time.RFC3339Nano), sess.ExpiresAt.Format(time.RFC3339Nano), sess.UserAgent, ip)
	if err != nil {
		return "", sess, err
	}
	_, _ = s.db.ExecContext(ctx, `UPDATE users SET last_login = ? WHERE id = ?`, now(), userID)
	return token, sess, nil
}

func clipStr(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// UserBySecret finds who a session token or a personal API token belongs to, and marks it
// used. kind is "session" or "token"; key identifies the session (its hash) or token id.
func (s *Store) UserBySecret(ctx context.Context, secret string) (u User, kind, key string, err error) {
	if err = s.acc(ctx); err != nil || secret == "" {
		if err == nil {
			err = ErrNotFound
		}
		return
	}
	h := HashSecret(secret)
	t := time.Now().UTC()
	var userID, expires string
	err = s.db.QueryRowContext(ctx, `SELECT user_id, expires_at FROM sessions WHERE token_hash = ?`, h).Scan(&userID, &expires)
	if err == nil {
		exp, _ := time.Parse(time.RFC3339Nano, expires)
		if t.After(exp) {
			_, _ = s.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash = ?`, h)
			return u, "", "", ErrNotFound
		}
		// Sliding expiry: using a session keeps it alive.
		_, _ = s.db.ExecContext(ctx, `UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?`, t.Format(time.RFC3339Nano), t.Add(SessionTTL).Format(time.RFC3339Nano), h)
		u, err = s.GetUser(ctx, userID)
		return u, "session", h, err
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return
	}
	var id string
	err = s.db.QueryRowContext(ctx, `SELECT id, user_id FROM user_tokens WHERE hash = ?`, h).Scan(&id, &userID)
	if errors.Is(err, sql.ErrNoRows) {
		return u, "", "", ErrNotFound
	}
	if err != nil {
		return
	}
	_, _ = s.db.ExecContext(ctx, `UPDATE user_tokens SET last_used = ? WHERE id = ?`, now(), id)
	u, err = s.GetUser(ctx, userID)
	return u, "token", id, err
}

func (s *Store) ListSessions(ctx context.Context, userID string) ([]Session, error) {
	if err := s.acc(ctx); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT token_hash, created_at, last_seen, expires_at, user_agent, ip FROM sessions WHERE user_id = ? ORDER BY last_seen DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Session{}
	t := time.Now().UTC()
	for rows.Next() {
		var x Session
		var h, c, l, e string
		if err := rows.Scan(&h, &c, &l, &e, &x.UserAgent, &x.IP); err != nil {
			return nil, err
		}
		x.ID = h[:12]
		x.CreatedAt, _ = time.Parse(time.RFC3339Nano, c)
		x.LastSeen, _ = time.Parse(time.RFC3339Nano, l)
		x.ExpiresAt, _ = time.Parse(time.RFC3339Nano, e)
		if t.Before(x.ExpiresAt) {
			out = append(out, x)
		}
	}
	return out, rows.Err()
}

// EndSession signs out one session: by its full hash, or by its short id for that user.
func (s *Store) EndSession(ctx context.Context, userID, idOrHash string) error {
	if err := s.acc(ctx); err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = ? AND (token_hash = ? OR substr(token_hash, 1, 12) = ?)`, userID, idOrHash, idOrHash)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// EndOtherSessions signs a person out everywhere except keep (a token hash).
func (s *Store) EndOtherSessions(ctx context.Context, userID, keep string) error {
	if err := s.acc(ctx); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`, userID, keep)
	return err
}

/* ---------------- personal API tokens ---------------- */

func (s *Store) CreateToken(ctx context.Context, userID, label string) (string, Token, error) {
	if err := s.acc(ctx); err != nil {
		return "", Token{}, err
	}
	secret := "ayt_" + randHex(24)
	tk := Token{ID: "tok_" + randHex(5), UserID: userID, Label: label, Prefix: secret[:10], CreatedAt: time.Now().UTC()}
	_, err := s.db.ExecContext(ctx, `INSERT INTO user_tokens (id, user_id, label, prefix, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		tk.ID, userID, label, tk.Prefix, HashSecret(secret), now())
	return secret, tk, err
}

func (s *Store) ListTokens(ctx context.Context, userID string) ([]Token, error) {
	if err := s.acc(ctx); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id, label, prefix, created_at, last_used FROM user_tokens WHERE user_id = ? ORDER BY created_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Token{}
	for rows.Next() {
		var tk Token
		var c string
		var l sql.NullString
		if err := rows.Scan(&tk.ID, &tk.Label, &tk.Prefix, &c, &l); err != nil {
			return nil, err
		}
		tk.CreatedAt, _ = time.Parse(time.RFC3339Nano, c)
		tk.LastUsed = parseTime(l)
		out = append(out, tk)
	}
	return out, rows.Err()
}

func (s *Store) DeleteToken(ctx context.Context, userID, id string) error {
	if err := s.acc(ctx); err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM user_tokens WHERE user_id = ? AND id = ?`, userID, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
