BEGIN;

CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    branch TEXT NOT NULL DEFAULT 'main',
    deployment_mode TEXT NOT NULL CHECK (deployment_mode IN ('server', 'serverless')),
    active_deployment_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deployments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_projects_active_deployment') THEN
    ALTER TABLE projects
      ADD CONSTRAINT fk_projects_active_deployment
      FOREIGN KEY (active_deployment_id) REFERENCES deployments(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_deployments_project_created_at
    ON deployments (project_id, created_at DESC);

COMMIT;
