package store

import (
	"context"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"time"

	"ayana/pkg/config"

	_ "modernc.org/sqlite" // pure Go: no CGO, so the single binary builds anywhere
)

//go:embed migrations/*.sql
var migrations embed.FS

// ErrNotFound is returned when a domain, service or snapshot does not exist.
var ErrNotFound = errors.New("not found")

// ErrConflict is returned when a unique name or host is already taken.
var ErrConflict = errors.New("already exists")

// Store keeps config in SQLite (WAL). Lite mode; cluster mode will put PostgreSQL behind
// the same methods.
type Store struct {
	db       *sql.DB
	accounts accounts // dashboard sign-in: accounts.go
}

// Open opens (and creates or migrates) the database at path. Use ":memory:" in tests.
func Open(path string) (*Store, error) {
	dsn := path
	if path != ":memory:" {
		dsn = "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	if path == ":memory:" {
		db.SetMaxOpenConns(1) // every connection to :memory: is its own database
	}
	s := &Store{db: db}
	if err := s.migrate(context.Background()); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate: %w", err)
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`); err != nil {
		return err
	}
	var current int
	_ = s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(version), 0) FROM schema_version`).Scan(&current)

	files, err := fs.Glob(migrations, "migrations/*.sql")
	if err != nil {
		return err
	}
	sort.Strings(files)
	for i, f := range files {
		v := i + 1
		if v <= current {
			continue
		}
		body, err := migrations.ReadFile(f)
		if err != nil {
			return err
		}
		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, string(body)); err != nil {
			tx.Rollback()
			return fmt.Errorf("%s: %w", f, err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO schema_version (version) VALUES (?)`, v); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func isUnique(err error) bool { return err != nil && strings.Contains(err.Error(), "UNIQUE") }

/* ---------------- Services ---------------- */

func (s *Store) ListServices(ctx context.Context) ([]config.Service, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT body FROM services ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []config.Service{}
	for rows.Next() {
		var body string
		var svc config.Service
		if err := rows.Scan(&body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(body), &svc); err != nil {
			return nil, err
		}
		out = append(out, svc)
	}
	return out, rows.Err()
}

func (s *Store) GetService(ctx context.Context, id string) (config.Service, error) {
	var body string
	var svc config.Service
	err := s.db.QueryRowContext(ctx, `SELECT body FROM services WHERE id = ?`, id).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return svc, ErrNotFound
	}
	if err != nil {
		return svc, err
	}
	return svc, json.Unmarshal([]byte(body), &svc)
}

// PutService inserts or replaces a service by id.
func (s *Store) PutService(ctx context.Context, svc config.Service) (config.Service, error) {
	svc.UpdatedAt = time.Now().UTC()
	body, _ := json.Marshal(svc)
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO services (id, name, body, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET name = excluded.name, body = excluded.body, updated_at = excluded.updated_at`,
		svc.ID, svc.Name, string(body), now())
	if isUnique(err) {
		return svc, ErrConflict
	}
	return svc, err
}

func (s *Store) DeleteService(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM services WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

/* ---------------- Domains and snapshots ---------------- */

func (s *Store) ListDomains(ctx context.Context) ([]config.Domain, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT body FROM domains ORDER BY host`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []config.Domain{}
	for rows.Next() {
		var body string
		var d config.Domain
		if err := rows.Scan(&body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(body), &d); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) GetDomain(ctx context.Context, id string) (config.Domain, error) {
	var body string
	var d config.Domain
	err := s.db.QueryRowContext(ctx, `SELECT body FROM domains WHERE id = ?`, id).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return d, ErrNotFound
	}
	if err != nil {
		return d, err
	}
	return d, json.Unmarshal([]byte(body), &d)
}

// ApplyDomain stores d as the next version and records a snapshot, in one transaction.
// The returned domain carries its new version number.
func (s *Store) ApplyDomain(ctx context.Context, d config.Domain, author, summary string) (config.Domain, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return d, err
	}
	defer tx.Rollback()
	saved, err := applyTx(ctx, tx, d, author, summary)
	if err != nil {
		return d, err
	}
	return saved, tx.Commit()
}

// ApplyChangeset writes several services and sites in one transaction, so a change that
// spans sites (re-pointing a shared service) never lands half done. Each site becomes its
// next version.
func (s *Store) ApplyChangeset(ctx context.Context, svcs []config.Service, ds []config.Domain, author, summary string) ([]config.Domain, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	for _, svc := range svcs {
		if err := putServiceTx(ctx, tx, svc); err != nil {
			return nil, err
		}
	}
	out := make([]config.Domain, 0, len(ds))
	for _, d := range ds {
		saved, err := applyTx(ctx, tx, d, author, summary)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", d.Host, err)
		}
		out = append(out, saved)
	}
	return out, tx.Commit()
}

func putServiceTx(ctx context.Context, tx *sql.Tx, svc config.Service) error {
	svc.UpdatedAt = time.Now().UTC()
	body, _ := json.Marshal(svc)
	_, err := tx.ExecContext(ctx,
		`INSERT INTO services (id, name, body, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET name = excluded.name, body = excluded.body, updated_at = excluded.updated_at`,
		svc.ID, svc.Name, string(body), now())
	if isUnique(err) {
		return fmt.Errorf("service %s: %w", svc.Name, ErrConflict)
	}
	return err
}

func applyTx(ctx context.Context, tx *sql.Tx, d config.Domain, author, summary string) (config.Domain, error) {
	var current int
	err := tx.QueryRowContext(ctx, `SELECT version FROM domains WHERE id = ?`, d.ID).Scan(&current)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return d, err
	}
	d.Version = current + 1
	d.UpdatedAt = time.Now().UTC()
	body, _ := json.Marshal(d)
	_, err = tx.ExecContext(ctx,
		`INSERT INTO domains (id, host, version, body, updated_at) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET host = excluded.host, version = excluded.version, body = excluded.body, updated_at = excluded.updated_at`,
		d.ID, d.Host, d.Version, string(body), now())
	if isUnique(err) {
		return d, ErrConflict
	}
	if err != nil {
		return d, err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO snapshots (domain_id, version, author, summary, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		d.ID, d.Version, author, summary, string(body), now())
	return d, err
}

// State reads the whole edge.
func (s *Store) State(ctx context.Context) (config.EdgeState, error) {
	ds, err := s.ListDomains(ctx)
	if err != nil {
		return config.EdgeState{}, err
	}
	svcs, err := s.ListServices(ctx)
	return config.EdgeState{Sites: ds, Services: svcs}, err
}

// SnapshotEdge records the whole edge as it is now, for the Topology timeline.
func (s *Store) SnapshotEdge(ctx context.Context, author, summary string) (config.EdgeSnapshot, error) {
	st, err := s.State(ctx)
	if err != nil {
		return config.EdgeSnapshot{}, err
	}
	body, _ := json.Marshal(st)
	res, err := s.db.ExecContext(ctx,
		`INSERT INTO edge_snapshots (author, summary, sites, services, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		author, summary, len(st.Sites), len(st.Services), string(body), now())
	if err != nil {
		return config.EdgeSnapshot{}, err
	}
	id, _ := res.LastInsertId()
	return config.EdgeSnapshot{ID: id, Author: author, Summary: summary, Sites: len(st.Sites), Services: len(st.Services), CreatedAt: time.Now().UTC()}, nil
}

// ListEdgeSnapshots returns the timeline, newest first, without the bodies.
func (s *Store) ListEdgeSnapshots(ctx context.Context, limit int) ([]config.EdgeSnapshot, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id, author, summary, sites, services, created_at FROM edge_snapshots ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []config.EdgeSnapshot{}
	for rows.Next() {
		var e config.EdgeSnapshot
		var created string
		if err := rows.Scan(&e.ID, &e.Author, &e.Summary, &e.Sites, &e.Services, &created); err != nil {
			return nil, err
		}
		e.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
		out = append(out, e)
	}
	return out, rows.Err()
}

// GetEdgeSnapshot returns one point on the timeline with the full edge state.
func (s *Store) GetEdgeSnapshot(ctx context.Context, id int64) (config.EdgeSnapshot, error) {
	var e config.EdgeSnapshot
	var created, body string
	err := s.db.QueryRowContext(ctx, `SELECT id, author, summary, sites, services, created_at, body FROM edge_snapshots WHERE id = ?`, id).
		Scan(&e.ID, &e.Author, &e.Summary, &e.Sites, &e.Services, &created, &body)
	if errors.Is(err, sql.ErrNoRows) {
		return e, ErrNotFound
	}
	if err != nil {
		return e, err
	}
	e.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	var st config.EdgeState
	if err := json.Unmarshal([]byte(body), &st); err != nil {
		return e, err
	}
	e.State = &st
	return e, nil
}

// Restore makes the edge match st in one transaction: services and sites in st are written
// (each site as a new version, so per-site history continues), everything else is removed.
func (s *Store) Restore(ctx context.Context, st config.EdgeState, author, summary string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	keepSvc, keepSite := map[string]bool{}, map[string]bool{}
	for _, svc := range st.Services {
		keepSvc[svc.ID] = true
	}
	for _, d := range st.Sites {
		keepSite[d.ID] = true
	}
	// Remove first, so a restored site or service may take a host or name held now by one
	// that is going away.
	if err := dropExcept(ctx, tx, "domains", keepSite); err != nil {
		return err
	}
	if err := dropExcept(ctx, tx, "services", keepSvc); err != nil {
		return err
	}
	for _, svc := range st.Services {
		if err := putServiceTx(ctx, tx, svc); err != nil {
			return err
		}
	}
	for _, d := range st.Sites {
		// A site that would not change keeps its version, so its own history stays quiet.
		var body string
		err := tx.QueryRowContext(ctx, `SELECT body FROM domains WHERE id = ?`, d.ID).Scan(&body)
		if err == nil {
			var cur config.Domain
			if json.Unmarshal([]byte(body), &cur) == nil && sameSite(cur, d) {
				continue
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err := applyTx(ctx, tx, d, author, summary); err != nil {
			return fmt.Errorf("%s: %w", d.Host, err)
		}
	}
	return tx.Commit()
}

// dropExcept deletes every row of table (domains or services) whose id is not in keep.
func dropExcept(ctx context.Context, tx *sql.Tx, table string, keep map[string]bool) error {
	rows, err := tx.QueryContext(ctx, `SELECT id FROM `+table)
	if err != nil {
		return err
	}
	var drop []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		if !keep[id] {
			drop = append(drop, id)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, id := range drop {
		if _, err := tx.ExecContext(ctx, `DELETE FROM `+table+` WHERE id = ?`, id); err != nil {
			return err
		}
		if table == "domains" {
			// Same as DeleteDomain: the site's own history goes with it; the edge timeline keeps it.
			if _, err := tx.ExecContext(ctx, `DELETE FROM snapshots WHERE domain_id = ?`, id); err != nil {
				return err
			}
		}
	}
	return nil
}

// sameSite reports whether two versions of a site hold the same settings.
func sameSite(a, b config.Domain) bool {
	a.Version, b.Version = 0, 0
	a.UpdatedAt, b.UpdatedAt = time.Time{}, time.Time{}
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	return string(ja) == string(jb)
}

// DeleteDomain removes a domain and its history.
func (s *Store) DeleteDomain(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `DELETE FROM domains WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM snapshots WHERE domain_id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func scanSnapshot(sc interface{ Scan(...any) error }) (config.Snapshot, error) {
	var snap config.Snapshot
	var body, created string
	if err := sc.Scan(&snap.ID, &snap.DomainID, &snap.Version, &snap.Author, &snap.Summary, &body, &created); err != nil {
		return snap, err
	}
	snap.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	return snap, json.Unmarshal([]byte(body), &snap.Config)
}

// ListSnapshots returns a domain's versions, newest first.
func (s *Store) ListSnapshots(ctx context.Context, domainID string, limit int) ([]config.Snapshot, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, domain_id, version, author, summary, body, created_at FROM snapshots
		 WHERE domain_id = ? ORDER BY version DESC LIMIT ?`, domainID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []config.Snapshot{}
	for rows.Next() {
		snap, err := scanSnapshot(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, snap)
	}
	return out, rows.Err()
}

func (s *Store) GetSnapshot(ctx context.Context, domainID string, version int) (config.Snapshot, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id, domain_id, version, author, summary, body, created_at FROM snapshots WHERE domain_id = ? AND version = ?`,
		domainID, version)
	snap, err := scanSnapshot(row)
	if errors.Is(err, sql.ErrNoRows) {
		return snap, ErrNotFound
	}
	return snap, err
}
