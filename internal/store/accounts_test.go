package store

import (
	"context"
	"path/filepath"
	"testing"
)

// A database made by the first accounts release (roles, no usernames) keeps its people and
// can sign them in by a username taken from their email.
func TestUpgradeUsersFromFirstRelease(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "old.db")
	old, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL,
			hash TEXT NOT NULL, created_at TEXT NOT NULL, last_login TEXT)`,
		`INSERT INTO users VALUES ('usr_a', 'Ratna.S@example.com', 'Ratna', 'owner', 'h1', '2026-12-01T00:00:00Z', NULL)`,
		`INSERT INTO users VALUES ('usr_b', 'ratna.s@other.example', 'Ratna B', 'viewer', 'h2', '2026-12-02T00:00:00Z', NULL)`,
		`INSERT INTO users VALUES ('usr_c', 'x@example.com', 'X', 'admin', 'h3', '2026-12-03T00:00:00Z', NULL)`,
	} {
		if _, err := old.db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	old.Close()

	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	want := map[string]string{"usr_a": "ratna.s", "usr_b": "ratna.s2", "usr_c": "x00"}
	for id, name := range want {
		u, err := st.GetUser(ctx, id)
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if u.Username != name || u.Hash == "" {
			t.Fatalf("%s: username %q, want %q", id, u.Username, name)
		}
	}
	if u, err := st.UserByLogin(ctx, "ratna.s"); err != nil || u.ID != "usr_a" {
		t.Fatalf("sign in by the new username: %v %+v", err, u)
	}
	// New people can be added now that roles are gone.
	if _, err := st.CreateUser(ctx, "budi", "budi@example.com", "Budi", "h"); err != nil {
		t.Fatalf("create after upgrade: %v", err)
	}
	if _, err := st.CreateUser(ctx, "ratna.s", "new@example.com", "Dup", "h"); err != ErrConflict {
		t.Fatalf("usernames stay unique: %v", err)
	}
}
