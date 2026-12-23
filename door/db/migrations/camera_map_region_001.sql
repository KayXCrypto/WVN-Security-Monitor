-- Camera Map regions ("vung"): CAD-style painted areas over a floor plan, grouped
-- in layers that can be shown/hidden. Visible and editable by map editors only.
-- Safe to re-run.
CREATE TABLE IF NOT EXISTS camera_map_layer (
    id              serial PRIMARY KEY,
    name            text NOT NULL UNIQUE,
    color           text NOT NULL DEFAULT '#1f77b4',          -- #rrggbb
    opacity         double precision NOT NULL DEFAULT 0.25 CHECK (opacity >= 0 AND opacity <= 1),
    sort_order      integer NOT NULL DEFAULT 0,
    visible_default boolean NOT NULL DEFAULT true,
    created_by      text,
    updated_by      text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

INSERT INTO camera_map_layer (name, color, sort_order) VALUES ('Default', '#1f77b4', 0)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS camera_map_region (
    id          serial PRIMARY KEY,
    map_id      integer NOT NULL REFERENCES camera_map(id) ON DELETE CASCADE,
    layer_id    integer NOT NULL REFERENCES camera_map_layer(id),
    kind        text NOT NULL CHECK (kind IN ('polygon', 'rect', 'circle', 'stroke')),
    -- Plan fractions 0..1. polygon/stroke: {"points": [[x, y], ...]} (+ "width" for a
    -- stroke); rect: 4 corner points; circle: {"center": [x, y], "r": radius}.
    -- Lengths (width, r) are fractions of the plan WIDTH, like a pin's view range.
    geom        jsonb NOT NULL,
    name        text NOT NULL DEFAULT '',
    note        text NOT NULL DEFAULT '',
    color       text,                                           -- override of the layer colour
    created_by  text,
    updated_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS camera_map_region_map ON camera_map_region (map_id);
CREATE INDEX IF NOT EXISTS camera_map_region_layer ON camera_map_region (layer_id);
