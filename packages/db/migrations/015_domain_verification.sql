BEGIN;

-- Proof of ownership for custom domains. A domain added by an account that is not an admin is
-- pending until its owner publishes a TXT record with the token; only verified domains are served.
-- Several projects may hold the same hostname while it is pending, so a false claim cannot block
-- the real owner. Only one project can verify it.
ALTER TABLE domains
  ADD COLUMN IF NOT EXISTS verification_token TEXT,
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;

-- Domains added before verification existed keep working.
UPDATE domains SET verified_at = created_at WHERE verified_at IS NULL AND verification_token IS NULL;

ALTER TABLE domains DROP CONSTRAINT IF EXISTS domains_pkey;
ALTER TABLE domains ADD CONSTRAINT domains_pkey PRIMARY KEY (hostname, project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_domains_verified ON domains (hostname) WHERE verified_at IS NOT NULL;

COMMIT;
