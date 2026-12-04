-- Small state the dashboard keeps on the edge for itself, like item positions on the
-- Topology map. Not configuration: no versions, not on the timeline.
CREATE TABLE ui_state (
    key        TEXT PRIMARY KEY,
    body       TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
