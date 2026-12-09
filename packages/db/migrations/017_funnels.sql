BEGIN;

-- Tailscale Funnel: each row is one Tailscale node Runix runs, publishing one project (or, with no
-- project, the dashboard) at https://<node name>.<tailnet>.ts.net. Funnel serves only a node's
-- own name, so every published app needs a node of its own.
CREATE TABLE IF NOT EXISTS funnels (
    -- The machine name Runix asks Tailscale for. Tailscale may add a suffix (name-1) if it is taken.
    name TEXT PRIMARY KEY CHECK (name ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'),
    project_id UUID UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
    -- The node's DNS name once it is connected, read from the node itself.
    hostname TEXT UNIQUE CHECK (hostname = lower(hostname)),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one node publishes the dashboard.
CREATE UNIQUE INDEX IF NOT EXISTS idx_funnels_dashboard ON funnels ((project_id IS NULL)) WHERE project_id IS NULL;

COMMIT;
