-- Door markers share the existing Camera Layout floor plans.
-- Run once with a PostgreSQL account that can CREATE TABLE / CREATE INDEX.
CREATE TABLE IF NOT EXISTS itsec_camera_map_door_marker (
    id SERIAL PRIMARY KEY,
    map_id INT NOT NULL REFERENCES itsec_camera_map(id) ON DELETE CASCADE,
    door_ref TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    x DOUBLE PRECISION NOT NULL CHECK (x >= 0 AND x <= 1),
    y DOUBLE PRECISION NOT NULL CHECK (y >= 0 AND y <= 1),
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    updated_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_camera_map_door_marker_map
    ON itsec_camera_map_door_marker(map_id);
