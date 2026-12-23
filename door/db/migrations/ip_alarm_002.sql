-- Honeywell IP Alarm II phase 2:
-- 1. Allow standalone IP Alarm zones (exit doors without card readers, perimeter beams,
-- SOS stations) to link directly to CCTV cameras with optional AI door-zone ROI.
-- 2. Allow security_evidence rows to belong to EITHER a security_door (merged door+alarm)
-- OR a standalone ip_alarm_zone (door_id nullable, alarm_zone_id populated).
-- 3. Disable legacy card-swipe capture_enabled flags on security_door (capture is now
-- triggered strictly by IP Alarm events, never by routine card/face swipes).

CREATE TABLE IF NOT EXISTS ip_alarm_zone_camera (
    id          SERIAL PRIMARY KEY,
    zone_id     INTEGER NOT NULL REFERENCES ip_alarm_zones(id) ON DELETE CASCADE,
    nvr_ip      TEXT NOT NULL,
    channel_id  INTEGER NOT NULL,
    camera_name TEXT,
    camera_ip   TEXT,
    door_region TEXT,
    created_by  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (zone_id, nvr_ip, channel_id)
);

CREATE INDEX IF NOT EXISTS ip_alarm_zone_camera_zone_idx
    ON ip_alarm_zone_camera (zone_id);

ALTER TABLE security_evidence
    ALTER COLUMN door_id DROP NOT NULL;

ALTER TABLE security_evidence
    ADD COLUMN IF NOT EXISTS alarm_zone_id INTEGER REFERENCES ip_alarm_zones(id) ON DELETE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS security_evidence_alarm_zone_uniq
    ON security_evidence (alarm_zone_id, nvr_ip, channel_id, event_time)
    WHERE alarm_zone_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS security_evidence_alarm_zone_idx
    ON security_evidence (alarm_zone_id, event_time DESC)
    WHERE alarm_zone_id IS NOT NULL;

UPDATE security_door
SET capture_enabled = FALSE
WHERE capture_enabled = TRUE;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_user') THEN
        ALTER TABLE ip_alarm_zone_camera OWNER TO admin_user;
        ALTER SEQUENCE ip_alarm_zone_camera_id_seq OWNER TO admin_user;
    END IF;
END $$;
