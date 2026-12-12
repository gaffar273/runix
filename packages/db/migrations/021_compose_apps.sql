BEGIN;

ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_deployment_mode_check;
ALTER TABLE projects ADD CONSTRAINT projects_deployment_mode_check
  CHECK (deployment_mode IN ('server', 'serverless', 'static', 'compose'));

-- The public service is selected separately from the private services in the stack.
-- A NULL template means the Compose file comes from the repository or upload.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS compose_service TEXT,
  ADD COLUMN IF NOT EXISTS compose_template TEXT,
  ADD COLUMN IF NOT EXISTS compose_secret TEXT,
  -- The candidate until activation commits, then the old stack until cleanup finishes.
  ADD COLUMN IF NOT EXISTS compose_pending_id UUID REFERENCES deployments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS compose_auto_port BOOLEAN NOT NULL DEFAULT false;

COMMIT;
