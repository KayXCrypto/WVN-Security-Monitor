-- Camera Map: floor plans of each area, with every camera pinned where it hangs.
--
-- Why: the camera list says which recorder and channel a camera is on, never
-- where on the floor it is. WIN-PAK keeps that picture for doors; cameras had
-- nothing, so finding the camera that covers a spot meant asking around.
--
-- The plan is stored in the database rather than on disk so every gunicorn
-- worker serves the same file and the plans are backed up with the rest of the
-- data. PDF and TIFF plans arrive already rendered to PNG by the browser; SVG is
-- kept as SVG so it stays sharp when zoomed.
CREATE TABLE IF NOT EXISTS camera_map (
    id          serial PRIMARY KEY,
    name        varchar(120) NOT NULL,
    building    varchar(64),
    sort_order  integer NOT NULL DEFAULT 0,
    image       bytea NOT NULL,
    mime        varchar(40) NOT NULL,
    width       integer,
    height      integer,
    file_name   varchar(255),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    updated_by  varchar(128)
);

-- One pin per camera. Positions are fractions of the plan's width and height
-- (0..1), so replacing a plan with a sharper export of the same drawing keeps
-- every pin where it was.
--
-- Keyed like camera_purchase: the camera's serial, or 'ip:<address>' while it
-- reports none, so a pin follows a camera that is re-addressed or moved to
-- another recorder. A camera hangs in one place, hence UNIQUE: placing it on a
-- second plan moves it. The IP and name are kept as last seen so a pin whose
-- camera has left every recorder can still say what it was.
CREATE TABLE IF NOT EXISTS camera_map_marker (
    id          serial PRIMARY KEY,
    map_id      integer NOT NULL REFERENCES camera_map(id) ON DELETE CASCADE,
    camera_key  text NOT NULL UNIQUE,
    x           real NOT NULL CHECK (x >= 0 AND x <= 1),
    y           real NOT NULL CHECK (y >= 0 AND y <= 1),
    direction   real NOT NULL DEFAULT 0,      -- degrees, 0 = up, clockwise
    fov         real NOT NULL DEFAULT 70,     -- degrees of the view cone
    view_range  real NOT NULL DEFAULT 0.05,   -- cone length, fraction of plan width
    last_ip     varchar(64),
    last_name   text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    updated_by  varchar(128)
);

CREATE INDEX IF NOT EXISTS camera_map_marker_map_idx ON camera_map_marker (map_id);
