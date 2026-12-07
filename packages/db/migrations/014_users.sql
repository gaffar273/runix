BEGIN;

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (lower(email));

-- NULL owner: created before accounts existed. The first admin adopts these.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id);
CREATE INDEX IF NOT EXISTS idx_projects_user ON projects (user_id);

-- Dashboard and CLI sign-ins are API keys too: kind 'session' expires, kind 'key' lasts until revoked.
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'key' CHECK (kind IN ('key', 'session')),
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- Which Runix users may deploy from which GitHub installation (proven through GitHub sign-in).
CREATE TABLE IF NOT EXISTS github_installation_users (
    installation_id BIGINT NOT NULL REFERENCES github_installations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (installation_id, user_id)
);

COMMIT;
