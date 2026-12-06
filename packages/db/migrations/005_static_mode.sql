BEGIN;

ALTER TABLE projects
  DROP CONSTRAINT IF EXISTS projects_deployment_mode_check;

ALTER TABLE projects
  ADD CONSTRAINT projects_deployment_mode_check
  CHECK (deployment_mode IN ('server', 'serverless', 'static'));

ALTER TABLE deployments
  ADD COLUMN IF NOT EXISTS static_dir TEXT;

COMMIT;
