-- Security Map phase 1: access-control doors pinned on a Camera Map floor plan.
-- The plan picture and permissions are the Camera Map's (table camera_map); a
-- door is just another marker on it, like a camera pin. x/y are fractions of the
-- picture (0..1), same convention as camera_map_marker. ext_ref ties the door to
-- its access system: a WIN-PAK reader (DA_Clock.Seq) or an OCS terminal
-- (OCSTD_EventRecord.terminal_no) - that is where the door's swipe history lives.
CREATE TABLE IF NOT EXISTS security_door (
    id          serial PRIMARY KEY,
    map_id      integer NOT NULL REFERENCES camera_map(id) ON DELETE CASCADE,
    x           real NOT NULL CHECK (x >= 0 AND x <= 1),
    y           real NOT NULL CHECK (y >= 0 AND y <= 1),
    name        text NOT NULL,
    source      text NOT NULL CHECK (source IN ('winpak', 'ocs')),
    ext_ref     text NOT NULL,
    note        text,
    created_by  varchar(128),
    created_at  timestamptz DEFAULT now(),
    updated_by  varchar(128),
    updated_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS security_door_map_idx ON security_door (map_id);
