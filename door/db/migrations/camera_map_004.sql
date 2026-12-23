-- Camera Map: planned positions - a pin drawn where a camera WILL hang, before
-- the camera exists. Later a real camera is assigned to it (right-click), and
-- the pin keeps the position and aim that were drawn.
--
-- A planned pin has no camera_key (UNIQUE still holds: NULLs never collide) and
-- is named by `label` instead ("P-01", "Gate 2 PTZ"). The label stays after a
-- camera is assigned, so the card can say which planned spot it filled.
ALTER TABLE camera_map_marker ALTER COLUMN camera_key DROP NOT NULL;
ALTER TABLE camera_map_marker ADD COLUMN IF NOT EXISTS label varchar(60);
ALTER TABLE camera_map_marker DROP CONSTRAINT IF EXISTS camera_map_marker_named;
ALTER TABLE camera_map_marker ADD CONSTRAINT camera_map_marker_named
    CHECK (camera_key IS NOT NULL OR label IS NOT NULL);
