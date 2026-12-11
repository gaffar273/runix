BEGIN;

-- Where backups go. Each account keeps its own; S3 credentials never leave the API.
CREATE TABLE IF NOT EXISTS backup_destinations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    kind TEXT NOT NULL CHECK (kind IN ('local', 's3')),
    -- local: an absolute folder on the server (admins only); NULL means data/backups.
    path TEXT,
    -- s3: any S3-compatible storage (AWS, MinIO, R2, B2, Wasabi, ...).
    endpoint TEXT,
    region TEXT,
    bucket TEXT,
    prefix TEXT NOT NULL DEFAULT '',
    access_key_id TEXT,
    secret_access_key TEXT,
    force_path_style BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (kind = 'local' OR (endpoint IS NOT NULL AND bucket IS NOT NULL AND access_key_id IS NOT NULL
                              AND secret_access_key IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_backup_destinations_user ON backup_destinations (user_id);

-- One-click databases: a container on runix-apps with a named volume, owned like a project.
CREATE TABLE IF NOT EXISTS databases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (name ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
    engine TEXT NOT NULL CHECK (engine IN ('postgres', 'mysql', 'mariadb', 'redis', 'mongodb')),
    version TEXT NOT NULL,
    -- Container name (also the hostname apps use on runix-apps) and volume, fixed at creation.
    container_name TEXT NOT NULL UNIQUE,
    volume_name TEXT NOT NULL UNIQUE,
    db_name TEXT NOT NULL,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    memory_limit_mb INTEGER NOT NULL DEFAULT 512 CHECK (memory_limit_mb BETWEEN 128 AND 16384),
    -- Private by default. When public, the host port Docker publishes (kept across restarts).
    public BOOLEAN NOT NULL DEFAULT FALSE,
    public_port INTEGER UNIQUE CHECK (public_port BETWEEN 1 AND 65535),
    -- creating | running | error: what the last provisioning step did (the container's own state is read live).
    status TEXT NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'running', 'error')),
    status_message TEXT,
    backup_destination_id UUID REFERENCES backup_destinations(id) ON DELETE SET NULL,
    -- 0: no scheduled backups.
    backup_interval_hours INTEGER NOT NULL DEFAULT 0 CHECK (backup_interval_hours BETWEEN 0 AND 720),
    backup_keep INTEGER NOT NULL DEFAULT 7 CHECK (backup_keep BETWEEN 1 AND 365),
    next_backup_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, name)
);

-- A linked database puts its connection URL into the project's environment under env_var.
CREATE TABLE IF NOT EXISTS database_links (
    database_id UUID NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    env_var TEXT NOT NULL CHECK (env_var ~ '^[A-Za-z_][A-Za-z0-9_]*$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (database_id, project_id),
    UNIQUE (project_id, env_var)
);

CREATE TABLE IF NOT EXISTS database_backups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    database_id UUID NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
    destination_id UUID REFERENCES backup_destinations(id) ON DELETE SET NULL,
    -- What was backed up, so a restore can map it onto another database of the same engine.
    engine TEXT NOT NULL,
    version TEXT NOT NULL,
    source_db_name TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    -- File path (local) or object key (s3).
    location TEXT,
    size_bytes BIGINT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_database_backups_db ON database_backups (database_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_database_backups_queued ON database_backups (created_at) WHERE status = 'queued';

-- A restore replaces the target database's data with a backup (of the same engine).
CREATE TABLE IF NOT EXISTS database_restores (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    database_id UUID NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
    backup_id UUID REFERENCES database_backups(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_database_restores_db ON database_restores (database_id, created_at DESC);

COMMIT;
