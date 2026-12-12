BEGIN;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS root_directory text NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS watch_paths text[] NOT NULL DEFAULT '{}';
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS image_bytes bigint;
CREATE TABLE IF NOT EXISTS quick_links (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE
);
COMMIT;
