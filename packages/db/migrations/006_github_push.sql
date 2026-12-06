BEGIN;

ALTER TABLE deployments
  ADD COLUMN IF NOT EXISTS github_delivery TEXT,
  ADD COLUMN IF NOT EXISTS commit_sha TEXT,
  ADD COLUMN IF NOT EXISTS enqueued_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deployments_github_delivery
  ON deployments (project_id, github_delivery);

COMMIT;
