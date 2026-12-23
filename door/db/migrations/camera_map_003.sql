-- Camera Map: who has the page open right now, and on which plan / in edit
-- mode, so people drawing at the same time can see each other. One row per
-- browser tab, refreshed by the page's 3-second poll; rows older than a minute
-- are deleted on the next write. UNLOGGED: it is a heartbeat, not a record
-- (the activity log and the pins' updated_by keep who changed what).
CREATE UNLOGGED TABLE IF NOT EXISTS camera_map_presence (
    tab_id   varchar(32) PRIMARY KEY,
    username varchar(255) NOT NULL,
    map_id   integer,
    editing  boolean NOT NULL DEFAULT false,
    seen_at  timestamptz NOT NULL DEFAULT now()
);
