-- The metrics endpoint counts the webhook deliveries given up on (status
-- 'dead') at every scrape. They are few, so a partial index keeps that count
-- from reading every delivery the retention period keeps.
CREATE INDEX IF NOT EXISTS fiber_webhook_deliveries_dead_idx
  ON fiber_webhook_deliveries (created_at)
  WHERE status = 'dead';
