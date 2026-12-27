-- The administrator sets one duration for the site. Zero means manual dismissal.
ALTER TABLE review_settings ADD COLUMN IF NOT EXISTS notification_duration_seconds SMALLINT
  NOT NULL DEFAULT 5 CHECK (notification_duration_seconds IN (0, 3, 5, 8, 12));
