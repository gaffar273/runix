BEGIN;

-- CLI logins used to be API keys that never expired and survived a password change. They are
-- their own kind now: they expire after 90 days without use (apps/api/src/auth.ts).
ALTER TABLE api_keys DROP CONSTRAINT IF EXISTS api_keys_kind_check;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_kind_check CHECK (kind IN ('key', 'session', 'cli'));
-- The CLI names its logins "CLI on <computer>".
UPDATE api_keys SET kind = 'cli', expires_at = NOW() + INTERVAL '90 days'
  WHERE kind = 'key' AND user_id IS NOT NULL AND name LIKE 'CLI on %';

-- One-time codes an admin hands to someone who forgot their password. Only the hash is stored.
CREATE TABLE IF NOT EXISTS password_resets (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);

-- The worker builds several projects at once, but each project only one deployment at a time.
UPDATE deployments d SET status = 'failed', finished_at = NOW(), updated_at = NOW(),
    error_message = 'The worker stopped during this build. Deploy again.'
  WHERE status = 'building' AND EXISTS (SELECT 1 FROM deployments newer
    WHERE newer.project_id = d.project_id AND newer.status = 'building' AND (newer.created_at, newer.id) > (d.created_at, d.id));
CREATE UNIQUE INDEX IF NOT EXISTS one_build_per_project ON deployments (project_id) WHERE status = 'building';

-- The folder a static site's build writes to. Empty: dist, build, out or public.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS output_directory TEXT NOT NULL DEFAULT '';

COMMIT;
