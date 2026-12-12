BEGIN;

-- Each preview has its own routing, deployment history and Compose volume namespace.
-- Keep the number when the parent goes away so cleanup can still find the resources.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS previews_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS preview_parent_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS preview_number INTEGER CHECK (preview_number > 0);

CREATE UNIQUE INDEX IF NOT EXISTS projects_preview ON projects (preview_parent_id, preview_number)
  WHERE preview_number IS NOT NULL;

-- Keep the last PR event even after cleanup so late deliveries cannot resurrect a closed PR.
CREATE TABLE IF NOT EXISTS preview_pulls (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  closed BOOLEAN NOT NULL,
  head TEXT,
  delivery TEXT NOT NULL,
  comment_after TIMESTAMPTZ,
  comment_url TEXT,
  PRIMARY KEY (project_id, number)
);

COMMIT;
