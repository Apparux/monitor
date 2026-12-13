-- Frozen migrate_to_16 and ROUTE_SCHEMA from 6363a7e4d248def5200889428586e990b7b8bc62.
ALTER TABLE node ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE node ADD COLUMN route_requested_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ping_task ADD COLUMN carrier TEXT;
ALTER TABLE ping_task ADD COLUMN family TEXT;
CREATE TABLE IF NOT EXISTS node_route (
    node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
    carrier TEXT NOT NULL, family TEXT NOT NULL, region TEXT NOT NULL, tested_at INTEGER NOT NULL,
    route TEXT, inferred INTEGER NOT NULL, hops TEXT NOT NULL, error TEXT,
    PRIMARY KEY (node_id, family, carrier)
) WITHOUT ROWID;
PRAGMA user_version = 16;
