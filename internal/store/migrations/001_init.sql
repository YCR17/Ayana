-- Config is stored as JSON documents (pkg/config); a few columns are pulled out for lookups.

CREATE TABLE services (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    body       TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE domains (
    id         TEXT PRIMARY KEY,
    host       TEXT NOT NULL UNIQUE,
    version    INTEGER NOT NULL,
    body       TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Every applied version of a domain, for history and one-click rollback.
CREATE TABLE snapshots (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    domain_id  TEXT NOT NULL,
    version    INTEGER NOT NULL,
    author     TEXT NOT NULL,
    summary    TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (domain_id, version)
);

CREATE INDEX snapshots_domain ON snapshots (domain_id, version DESC);
