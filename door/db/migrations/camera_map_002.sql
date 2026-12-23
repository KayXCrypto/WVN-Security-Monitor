-- Camera Map: a counter bumped every time a plan's picture is replaced or
-- turned. Pins are fractions of the picture, so a pin placed by someone still
-- looking at the old picture would land in the wrong spot; edits carry the
-- revision they were made against and a stale one is refused.
ALTER TABLE camera_map ADD COLUMN IF NOT EXISTS image_rev integer NOT NULL DEFAULT 1;
