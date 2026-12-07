BEGIN;

-- A deployment built from a folder uploaded with `runix deploy` instead of a Git checkout.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS source_archive TEXT;

COMMIT;
