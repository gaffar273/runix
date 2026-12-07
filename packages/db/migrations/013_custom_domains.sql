BEGIN;

-- Custom domains: extra hostnames that serve a project, next to <slug>.<base domain>.
CREATE TABLE IF NOT EXISTS domains (
    hostname TEXT PRIMARY KEY CHECK (hostname = lower(hostname)),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_domains_project ON domains (project_id);

COMMIT;
