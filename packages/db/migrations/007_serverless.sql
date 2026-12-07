BEGIN;

ALTER TABLE projects ADD COLUMN IF NOT EXISTS idle_timeout_sec INTEGER NOT NULL DEFAULT 300
  CHECK (idle_timeout_sec > 0);

ALTER TABLE deployments
  DROP CONSTRAINT IF EXISTS deployments_status_check,
  ADD CONSTRAINT deployments_status_check CHECK (status IN ('queued', 'building', 'live', 'failed', 'sleeping')),
  ADD COLUMN IF NOT EXISTS image_tag TEXT,
  ADD COLUMN IF NOT EXISTS runtime_config JSONB;

-- Older container deployments used the same deterministic image and container names.
UPDATE deployments d
SET image_tag = 'runix-' || p.slug || ':' || left(d.id::text, 8)
FROM projects p
WHERE d.project_id = p.id AND p.deployment_mode = 'serverless'
  AND d.container_name = 'runix-' || p.slug || '-' || left(d.id::text, 8)
  AND d.image_tag IS NULL;

COMMIT;
