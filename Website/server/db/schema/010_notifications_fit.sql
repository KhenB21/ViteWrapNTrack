-- Notifications keep a group key (category) and details (metadata) so repeat alerts update one
-- row instead of stacking, and the bell can list the products an alert is about.
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS category text,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

-- The web app uses 'urgent' and 'critical' for stock alerts.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_priority_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_priority_check
  CHECK (priority IN ('low', 'normal', 'high', 'urgent', 'critical'));

CREATE INDEX IF NOT EXISTS notifications_staff_recent ON notifications (staff_id, created_at DESC);

-- Settings page switches that were missing.
ALTER TABLE notification_settings
  ADD COLUMN IF NOT EXISTS expiration_alerts  boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS fast_moving_alerts boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS updated_at         timestamptz NOT NULL DEFAULT now();
