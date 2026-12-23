-- Security Map phase 3: link cameras to doors and keep an evidence frame pulled
-- from the linked camera's NVR playback each time an evidence-enabled door opens.
--
-- Capture is OFF per door by default (opt-in): a factory has ~747k card events a
-- week, so only doors the owner marks are polled and captured. The frame is taken
-- by RTSP playback at the swipe time (services/mdf/mdf_capture.grab_frame), the
-- same proven path the MDF cameras use.

-- Per-door opt-in + the poll cursor (newest swipe already turned into evidence, so
-- the poll only picks up opens after it; NULL seeds from "now" on first enable so
-- enabling does not backfill history). Source-local naive time, like the NVR clock.
ALTER TABLE security_door ADD COLUMN IF NOT EXISTS capture_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE security_door ADD COLUMN IF NOT EXISTS last_event_at timestamp;

-- A door may be watched by more than one camera. Each link is a concrete NVR
-- recording channel (what grab_frame plays back), not a camera_key - so it
-- survives a camera being re-serialled, and matches mdf_rooms (camera_nvr_ip,
-- camera_channel). name/ip are cached for display only.
CREATE TABLE IF NOT EXISTS security_door_camera (
    id          serial PRIMARY KEY,
    door_id     integer NOT NULL REFERENCES security_door(id) ON DELETE CASCADE,
    nvr_ip      text NOT NULL,
    channel_id  integer NOT NULL,
    camera_name text,
    camera_ip   text,
    created_by  varchar(128),
    created_at  timestamptz DEFAULT now(),
    UNIQUE (door_id, nvr_ip, channel_id)
);
CREATE INDEX IF NOT EXISTS security_door_camera_door_idx ON security_door_camera (door_id);

-- One captured frame per (door camera, door-open). The JPEG lives in the row so
-- retention is one DELETE (like camera_map plans). capture_state: NULL = pending,
-- 'done', 'failed' (gave up after retries), 'skipped'.
CREATE TABLE IF NOT EXISTS security_evidence (
    id            serial PRIMARY KEY,
    door_id       integer NOT NULL REFERENCES security_door(id) ON DELETE CASCADE,
    nvr_ip        text NOT NULL,
    channel_id    integer NOT NULL,
    event_time    timestamp NOT NULL,     -- source-local swipe time (NVR clock)
    person        text,
    card          text,
    direction     text,
    capture_state text,
    capture_tries integer NOT NULL DEFAULT 0,
    people_seen   integer,
    image         bytea,
    captured_at   timestamptz,
    created_at    timestamptz DEFAULT now(),
    UNIQUE (door_id, nvr_ip, channel_id, event_time)
);
CREATE INDEX IF NOT EXISTS security_evidence_door_idx ON security_evidence (door_id, event_time DESC);
CREATE INDEX IF NOT EXISTS security_evidence_pending_idx
    ON security_evidence (event_time) WHERE capture_state IS NULL;
