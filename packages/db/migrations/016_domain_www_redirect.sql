BEGIN;

-- A custom domain can also answer on its www/apex counterpart (www.example.com <-> example.com)
-- and redirect it to the domain itself. Off for existing domains, so nothing changes for them.
ALTER TABLE domains ADD COLUMN IF NOT EXISTS redirect_www BOOLEAN NOT NULL DEFAULT FALSE;

COMMIT;
