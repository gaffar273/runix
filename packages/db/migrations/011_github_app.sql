BEGIN;

-- Instance-wide settings, such as the GitHub App created from the dashboard.
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- GitHub accounts and organizations that installed the Runix GitHub App.
CREATE TABLE IF NOT EXISTS github_installations (
    id BIGINT PRIMARY KEY,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_github_installations_account
    ON github_installations (lower(account_login));

COMMIT;
