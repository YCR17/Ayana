-- The whole edge (every site and service) after each change: the Topology timeline,
-- edge-wide rollback and restore.
CREATE TABLE edge_snapshots (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    author     TEXT NOT NULL,
    summary    TEXT NOT NULL,
    sites      INTEGER NOT NULL,
    services   INTEGER NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL
);
