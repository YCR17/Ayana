package store

import (
	"context"
	"database/sql"
	"errors"
)

// GetUI returns the dashboard state stored under key, or ErrNotFound.
func (s *Store) GetUI(ctx context.Context, key string) (string, error) {
	var body string
	err := s.db.QueryRowContext(ctx, `SELECT body FROM ui_state WHERE key = ?`, key).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return body, err
}

// PutUI stores dashboard state under key, replacing what was there.
func (s *Store) PutUI(ctx context.Context, key, body string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO ui_state (key, body, updated_at) VALUES (?, ?, ?)
		 ON CONFLICT (key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
		key, body, now())
	return err
}
