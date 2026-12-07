BEGIN;

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS health_check_path TEXT
    CHECK (health_check_path IS NULL OR health_check_path ~ '^/[^\s]*$');

ALTER TABLE deployments
  DROP CONSTRAINT IF EXISTS deployments_status_check,
  ADD CONSTRAINT deployments_status_check
    CHECK (status IN ('queued', 'building', 'live', 'failed', 'sleeping', 'cancelled')),
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_deployments_status_updated
  ON deployments (status, updated_at)
  WHERE status IN ('queued', 'building');

COMMIT;
