BEGIN;

-- Only admins manage these hosts. Never return private_key in an API response.
CREATE TABLE IF NOT EXISTS servers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    username TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    domain TEXT NOT NULL UNIQUE,
    https BOOLEAN NOT NULL DEFAULT TRUE,
    http_port INTEGER NOT NULL DEFAULT 80 CHECK (http_port BETWEEN 1 AND 65535 AND (NOT https OR http_port=80)),
    checked_at TIMESTAMPTZ,
    docker_version TEXT,
    disk_total BIGINT,
    disk_available BIGINT,
    error TEXT,
    UNIQUE (host, port)
);

-- NULL keeps existing projects and deployments on this machine.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS server_id UUID REFERENCES servers(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_projects_server ON projects (server_id);
COMMIT;
