-- Honeywell IP Alarm II live integration tables (14 VISTA/IPM panels, 271 zones).
-- Zones may link to an existing security_door (so the door pin flashes red on alarm
-- and triggers AI door-ROI camera evidence capture) OR sit directly on a camera_map
-- floor plan (for perimeter/fence zones such as OW_11..36 that have no card reader).

CREATE TABLE IF NOT EXISTS ip_alarm_panels (
    panel_mac    VARCHAR(24) PRIMARY KEY,
    panel_ip     VARCHAR(45),
    name         VARCHAR(120) NOT NULL,
    mdl_id       INTEGER,
    online       BOOLEAN NOT NULL DEFAULT TRUE,
    last_seen    TIMESTAMP,
    last_keypad  TEXT,
    updated_at   TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ip_alarm_zones (
    id              SERIAL PRIMARY KEY,
    panel_mac       VARCHAR(24) NOT NULL REFERENCES ip_alarm_panels(panel_mac) ON DELETE CASCADE,
    zone_no         INTEGER NOT NULL,
    mdl_id          INTEGER,
    name            VARCHAR(120) NOT NULL,
    linked_door_id  INTEGER REFERENCES security_door(id) ON DELETE SET NULL,
    map_id          INTEGER REFERENCES camera_map(id) ON DELETE SET NULL,
    x               DOUBLE PRECISION,
    y               DOUBLE PRECISION,
    state           VARCHAR(16) NOT NULL DEFAULT 'normal',
    last_cid        VARCHAR(16),
    last_cid_desc   VARCHAR(120),
    active_since    TIMESTAMP,
    last_event_at   TIMESTAMP,
    ack_by          VARCHAR(80),
    ack_at          TIMESTAMP,
    updated_by      VARCHAR(80),
    updated_at      TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (panel_mac, zone_no)
);

CREATE INDEX IF NOT EXISTS idx_ip_alarm_zones_map ON ip_alarm_zones(map_id);
CREATE INDEX IF NOT EXISTS idx_ip_alarm_zones_door ON ip_alarm_zones(linked_door_id);
CREATE INDEX IF NOT EXISTS idx_ip_alarm_zones_state ON ip_alarm_zones(state);

CREATE TABLE IF NOT EXISTS ip_alarm_events (
    id           BIGSERIAL PRIMARY KEY,
    occurred_at  TIMESTAMP NOT NULL,
    panel_mac    VARCHAR(24) NOT NULL,
    zone_no      INTEGER,
    cid_code     VARCHAR(16) NOT NULL,
    qualifier    SMALLINT NOT NULL,
    category     VARCHAR(16) NOT NULL,
    description  VARCHAR(160),
    raw_line     TEXT,
    simulated    BOOLEAN NOT NULL DEFAULT FALSE,
    ack_by       VARCHAR(80),
    ack_at       TIMESTAMP,
    created_at   TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ip_alarm_events_time ON ip_alarm_events(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_ip_alarm_events_pz ON ip_alarm_events(panel_mac, zone_no, occurred_at DESC);

CREATE TABLE IF NOT EXISTS ip_alarm_cursor (
    id           INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    log_date     VARCHAR(16),
    byte_offset  BIGINT NOT NULL DEFAULT 0,
    updated_at   TIMESTAMP NOT NULL DEFAULT NOW()
);

INSERT INTO ip_alarm_cursor (id, log_date, byte_offset)
VALUES (1, NULL, 0)
ON CONFLICT (id) DO NOTHING;
