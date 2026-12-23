-- Security Map phase 3b: per-camera door region (MDF-style YOLOv4 person-tracking ROI).
-- Stored as normalized fractions "x1,y1,x2,y2" in 0..1 (or pixel coordinates for MDF
-- compatibility), so a box drawn on any preview resolution maps cleanly onto the NVR's
-- RTSP playback frame.
ALTER TABLE security_door_camera
    ADD COLUMN IF NOT EXISTS door_region text;
