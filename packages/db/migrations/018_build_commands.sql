BEGIN;

-- Per-project overrides for the generated build (Node.js and Railpack). NULL keeps the detected
-- command. A repository's own Dockerfile ignores them.
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS install_command TEXT CHECK (length(install_command) <= 2000),
  ADD COLUMN IF NOT EXISTS build_command TEXT CHECK (length(build_command) <= 2000),
  ADD COLUMN IF NOT EXISTS start_command TEXT CHECK (length(start_command) <= 2000),
  -- What the last build detected ({builder, language, install, build, start}), shown as defaults.
  ADD COLUMN IF NOT EXISTS build_info JSONB;

COMMIT;
